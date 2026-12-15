// The data epoch (SPEC A-11, ADR-0002 §4.32 D-49).
//
// The user's ruling: **do not estimate from stale history — start counting at
// what 0.5.1 saw after it went live.** The epoch is that instant
// (`2026-12-07T01:42:21Z`, the moment 0.5.1 was installed on <gateway-host> with
// sustained live on). Everything older stays in the database (nothing is
// deleted: it is the audit trail of why the numbers changed), but it must not
// reach the estimator — not the interval segments, not the sensitivity tiers,
// not the instance series, not the stability check, not `delta_unexplained`,
// not `flat_tokens_carried`.
//
// Why filter the *snapshot* instead of teaching the estimator about epochs: the
// estimator is a bit-for-bit port of the Python reference (SPEC B-7, golden at
// rtol 0). An epoch is a property of *this store and this operator*, not of the
// estimation method, so it is applied on the way in — the estimator then sees
// one coherent window of readings and every downstream quantity (sensitivity,
// instance series, stability, the flat carry) is epoch-only by construction
// rather than by a dozen extra branches.
//
// Three rules this module keeps, in the order the user cares about them:
//
//   1. **no old number may stand in for a new one**: below the gate the report
//      says `accumulating` and the value is `null` — never `0`, never the
//      pre-epoch estimate, never a 7-day figure promoted to a month;
//   2. **the refusal is inspectable**: `epoch{start, age_seconds, intervals,
//      points, sum_tokens, ready}` says how far the epoch has come, per account
//      and in aggregate, so "why is there no number" is a field and not a guess;
//   3. **a bad `dataSince` is an error, not a default**: a value that is not an
//      ISO-8601 UTC instant is refused by name (D-39), because silently
//      reverting to the built-in epoch would quietly mix two eras together.

import { STRUCTURAL_REASONS } from './estimate.js';
import { fmtTs, fmtTsSeconds, parseTs, pyRound } from './time.js';

/**
 * The instant 0.5.1 started sampling on the real host (D-49 #2).
 *
 * It is a *timestamp*, not a knob: `dataSince` may move it (moving it equals
 * restarting the game), but nothing computes it from the clock — a "now minus N
 * days" default would silently slide forward on every restart and quietly drop
 * the very data the operator is accumulating.
 */
export const DEFAULT_DATA_SINCE = '2026-12-07T01:42:21Z';

/**
 * The readiness gate — D-57 (v0.5.7) lowered it from `{intervals:3, points:3.0}`.
 *
 * The user's ruling: an all-blank page is not the goal; even ONE 30-minute
 * interval with ΣΔ>0 must publish a number (labelled 「样本少、仅参考」).
 * `intervals:1` + `points:0` makes the gate "one valid interval and any
 * positive movement"; the strict >0 is enforced upstream because a zero Δ
 * cannot price a rate. Lowering a gate never withdraws a number v1 published
 * (the golden fixture clears the old, stricter gate), so the Python golden at
 * rtol 0 is unaffected. The estimator's *internal* gates (5 intervals / short
 * windows) live in config.js and are untouched — D-33 keeps the reference.
 */
export const EPOCH_GATE = Object.freeze({ intervals: 1, points: 0 });

/** ISO-8601 UTC, second precision or finer, with the `Z` that makes it UTC. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/** A refused `dataSince`: a sentence with the fix, not a stack trace. */
export class DataSinceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DataSinceError';
    // the same marker `/health`/the CLI look for: this message *is* the report
    this.diagnosed = true;
  }
}

/**
 * `dataSince` → microseconds. A missing value is the built-in epoch; anything
 * present must be an ISO-8601 UTC instant or it is refused.
 *
 * Refused on purpose, every time: an offset that is not `Z` (a local wall clock
 * in a field that says UTC is how the ledger ended up eight hours off, T1), a
 * bare date (midnight in *which* zone?), a number, an empty string, `'default'`.
 * The operator typed a value; the plugin either obeys it or says why not.
 */
export function parseDataSince(value, { where = 'dataSince' } = {}) {
  if (value === null || value === undefined) return parseTs(DEFAULT_DATA_SINCE);
  const text = typeof value === 'string' ? value.trim() : null;
  if (text === null || text === '') {
    throw new DataSinceError(
      `${where} must be an ISO-8601 UTC instant like "${DEFAULT_DATA_SINCE}" (a string), `
      + `got ${JSON.stringify(value)} — an unreadable epoch is not replaced by the default, `
      + 'because that would mix two eras of data without saying so',
    );
  }
  if (!ISO_UTC.test(text)) {
    throw new DataSinceError(
      `${where} must be an ISO-8601 UTC instant like "${DEFAULT_DATA_SINCE}" `
      + `(YYYY-MM-DDTHH:MM:SSZ, the trailing Z is required), got ${JSON.stringify(value)} `
      + '— a wall-clock time in a field that promises UTC would move the epoch by the '
      + 'gateway\'s offset (the same mistake T1 fixed for the usage period)',
    );
  }
  const us = parseTs(text);
  if (us === null) {
    throw new DataSinceError(
      `${where} must be an ISO-8601 UTC instant like "${DEFAULT_DATA_SINCE}", and `
      + `${JSON.stringify(value)} is not a real instant (the shape is right, the date is not — `
      + 'check month/day/hour)',
    );
  }
  return us;
}

/** The canonical echo: `2026-12-07T01:42:21Z`, or microseconds when given. */
export function dataSinceText(us) {
  if (us === null || us === undefined) return null;
  return Number(us) % 1_000_000 === 0 ? fmtTsSeconds(us) : fmtTs(us);
}

/**
 * `{start, age_seconds}` — the two fields that answer "since when, and how long".
 *
 * `age_seconds` is signed: a `dataSince` in the future has not started, and
 * clamping it to 0 would turn "the epoch has not begun" into "it just began".
 * A caller that wants to say it in words says it in words (see `render.js`).
 */
export function epochStartBlock(startUs, nowUs) {
  const age = startUs === null || startUs === undefined
    ? null : pyRound((Number(nowUs) - Number(startUs)) / 1e6, 3);
  return { start: dataSinceText(startUs), age_seconds: age };
}

function atOf(point) {
  return parseTs(point && typeof point === 'object' ? point.at : point);
}

/**
 * The snapshot with everything older than the epoch removed — and the tally of
 * what was removed, so the refusal/filtering is auditable.
 *
 * Rows, history points **and** the current quota card are readings of a
 * percentage at an instant; a card read before the epoch is a pre-epoch reading
 * of "how much is used", so using it would put stale evidence in a fresh-era
 * report (the card's `read_at` is the instant it was read).
 *
 * Nothing here reconciles itself: if rows from before the epoch are dropped,
 * the pull's own `rows_kept` / `total_reported` no longer describe the row set,
 * and the estimator's count check refuses the snapshot. That is the correct
 * answer — the sources disagree — and the next pull (whose window starts at the
 * epoch, `collect.js`) makes them agree again. Silently rewriting the counts
 * would claim a reconciliation that never happened.
 */
export function filterSnapshot(snap, { startUs = null, annotate = true } = {}) {
  if (!snap || typeof snap !== 'object') throw new TypeError('filterSnapshot needs a snapshot');
  if (startUs === null || startUs === undefined) {
    return { snapshot: snap, audit: { start: null, filtered: false } };
  }
  const start = Number(startUs);
  const rowsIn = Array.isArray(snap.rows) ? snap.rows : [];
  const rows = [];
  let rowsUndated = 0;
  for (const row of rowsIn) {
    const t = parseTs(row && row.t);
    if (t === null) {
      rowsUndated += 1;
      continue;
    }
    if (t >= start) rows.push(row);
  }
  let pointsIn = 0;
  let pointsKept = 0;
  let pointsUndated = 0;
  const history = [];
  for (const entry of Array.isArray(snap.history) ? snap.history : []) {
    const lines = [];
    for (const line of (entry && entry.lines) || []) {
      const points = [];
      for (const point of (line && line.points) || []) {
        pointsIn += 1;
        const at = atOf(point);
        if (at === null) {
          pointsUndated += 1;
          continue;
        }
        if (at >= start) points.push(point);
      }
      pointsKept += points.length;
      // a line with no epoch point has no evidence in this era: it is not a
      // line of zeros, so it is dropped whole rather than left empty for the
      // estimator to interpret
      if (points.length) lines.push({ ...line, points });
    }
    history.push({ ...entry, lines });
  }
  const quotasIn = Array.isArray(snap.quotas) ? snap.quotas : [];
  const quotas = [];
  const cardsDropped = [];
  let cardsUndated = 0;
  for (const card of quotasIn) {
    const readAt = parseTs(card && card.read_at);
    if (readAt === null) {
      cardsUndated += 1;
      quotas.push(card); // an undated card cannot be placed in either era; the
      // estimator already treats a missing `read_at` as "as of the snapshot"
      continue;
    }
    if (readAt >= start) quotas.push(card);
    else if (card && card.pin) cardsDropped.push(card.pin);
  }
  const request = { ...(snap.request || {}) };
  const audit = {
    start: dataSinceText(start),
    rows_before: rowsIn.length,
    rows_after: rows.length,
    rows_undated: rowsUndated,
    points_before: pointsIn,
    points_after: pointsKept,
    points_undated: pointsUndated,
    cards_before: quotasIn.length,
    cards_after: quotas.length,
    cards_undated: cardsUndated,
    cards_dropped: cardsDropped.slice().sort(),
  };
  const existing = request.epoch && typeof request.epoch === 'object' ? request.epoch : null;
  if (!annotate) {
    // the reference reproduction (the CLI's `estimate`): the snapshot it hands the
    // estimator must keep the reference's own shape, so the tally stays in the
    // returned `audit` and out of `request`
  } else if (!existing) {
    // a caller that handed us a raw snapshot: this filter is the only one there
    // is, so its tally is the snapshot's tally
    request.epoch = audit;
  } else if (rowsIn.length !== rows.length || pointsIn !== pointsKept
    || quotasIn.length !== quotas.length) {
    // the store already filtered by era (`snapshot.js`); anything dropped here
    // means the two disagreed, which is a defect worth recording, not a number
    // to overwrite
    request.epoch = {
      ...existing,
      dropped_in_memory: {
        rows: rowsIn.length - rows.length,
        points: pointsIn - pointsKept,
        cards: quotasIn.length - quotas.length,
      },
    };
  }
  return {
    snapshot: { ...snap, rows, history, quotas, request },
    audit: {
      ...audit,
      start: dataSinceText(start),
      filtered: true,
    },
  };
}

/**
 * One account's epoch progress, read off the estimator's own headline batch.
 *
 * `monthly.interval` is the block the account's headline window produced
 * (`summarise` over the *scoped* intervals), so `n` / `sum_delta` / `sum_tokens`
 * are the same numbers the gates and the point estimate rest on. Computing them
 * a second time here would be a second definition of "valid interval".
 *
 * `points` is in **percentage points** (ΣΔ × 100): 1.0 means the windows moved
 * by one point in total. D-57 sets the gate's movement floor to 0, so the panel
 * prints the accumulated points as progress, not as a "需 3 点" target.
 */
export function progressOf(monthly) {
  const block = monthly && monthly.interval ? monthly.interval : null;
  if (!block) return { intervals: 0, points: 0.0, sum_tokens: 0 };
  const n = Number(block.n);
  const delta = Number(block.sum_delta);
  const tokens = Number(block.sum_tokens);
  return {
    intervals: Number.isFinite(n) ? n : 0,
    points: Number.isFinite(delta) ? pyRound(delta * 100.0, 3) : 0.0,
    sum_tokens: Number.isFinite(tokens) ? Math.trunc(tokens) : 0,
  };
}

function readyAt(progress, gate) {
  // D-57: the gate is `{intervals:1, points:0}`, but ΣΔ=0 cannot price a rate
  // (division by zero). A zero movement floor therefore means STRICTLY more
  // than zero points, not `>= 0`; a positive floor keeps its inclusive `>=`
  // (the v1 `{3, 3.0}` ruling allowed exactly 3.0).
  const movement = gate.points === 0
    ? progress.points > 0 : progress.points >= gate.points;
  return progress.intervals >= gate.intervals && movement;
}

/**
 * Why an account that is short of data is *not* simply accumulating.
 *
 * A structural reason is a statement about this account's ability to ever have
 * a month number (no percentage window, a credits window, a sliding 5-hour
 * window, a window whose start is unknown, an incomplete snapshot). Turning one
 * of those into 「积累中」 would promise a number that will never arrive, which
 * is worse than the honest refusal. Everything else — too few intervals, too
 * little movement — *is* "wait for more data", so it becomes `accumulating`.
 */
const NEVER_ACCUMULATES = new Set([
  ...STRUCTURAL_REASONS,
  // nothing to estimate from at all (no card, no percentage window)
  'no_quota_card', 'amount_window', 'five_hour_window_excluded', 'no_interval_source',
]);
/**
 * Codes that are a *consequence* of an empty epoch batch, not a verdict on the
 * account.
 *
 * With nothing in the era, "too few calls", "history gap", "coverage short"
 * and "primary window unusable" all fire because there are no rows. Softening
 * them keeps "waiting for data" from being printed as "cannot be estimated".
 * Everything a card alone can decide (`amount_window`, `sliding_window`,
 * `five_hour_window_excluded`, `no_quota_card`) and every real defect
 * (`snapshot_incomplete`, `window_failed`, `reading_unknown`) still refuses.
 */
const EMPTY_BATCH_CONSEQUENCES = new Set([
  'primary_window_unusable', 'too_few_calls', 'too_few_intervals', 'sum_delta_low',
  'history_gap', 'coverage_short', 'coverage_short_end', 'rate_unstable',
  'instance_dispersion', 'instance_inconsistent', 'only_7_days', 'no_interval_source',
  'not_read_since_reset', 'start_stale', 'delta_unexplained',
]);

/**
 * Attach the epoch blocks and apply the gate, in place, to one report.
 *
 * The report must have been produced by `estimate()` on an already-filtered
 * snapshot. Two invariants are enforced here rather than trusted:
 *
 *   * below the gate there is **no number** — `quota_month`, its band, the
 *     model shares derived from it, and the `ok` status are all withdrawn with
 *     `epoch_accumulating` as the reason (the estimator's own gates make this
 *     case unreachable today, which is exactly why it is written down: a later
 *     change to those gates must not be able to leak a number past the gate);
 *   * `counts.accounts_estimable` / `accounts_reference_only` are recomputed
 *     from the entries that survive, so the summary counts never describe the
 *     report that was, instead of the one being returned.
 */
export function applyEpochGate(report, {
  startUs = null, nowUs = Date.now() * 1000, gate = EPOCH_GATE, cardsDropped = [],
  certificatePreEpoch = false,
  // B-3 (v0.5.3): the tokens the store holds for the era, counted from the
  // table. Passed in rather than read here: this module must stay independent of
  // a store (`epoch.test.js` calls it on a plain report), and "the store's own
  // sum" has exactly one author (`store.eraTokenTotals`).
  eraTokens = null,
  // The estimator's output is compared key-for-key with the Python reference
  // (SPEC B-7, `rtol 0`), so a caller reproducing that report (the CLI's
  // `estimate`) asks for the withholding *without* the blocks: the reference
  // implementation has no `epoch` field to put there. The service, which knows
  // the store and the clock, asks for both.
  blocks = true,
} = {}) {
  if (!report || typeof report !== 'object') throw new TypeError('applyEpochGate needs a report');
  const monthly = Array.isArray(report.monthly) ? report.monthly : [];
  const dropped = new Set(cardsDropped);
  const start = epochStartBlock(startUs, nowUs);
  // The aggregate is the account closest to readiness, not the sum of all
  // accounts. Summing would turn three segments per account into "30/3": a
  // meter nobody can read. `sum_tokens` stays a sum because tokens *are*
  // additive and the total is the honest size of the era so far.
  //
  // F-1 (v0.5.4): **and only over the accounts that can ever produce a month
  // number.** On the real host the pair that cleared the gate (28 intervals,
  // 5.53 points) came from `vendor-a/acc-1` — an account with no month window, whose
  // own card says 「不可估」. The aggregate therefore said 「已累计 5.5 点 / 每账号需
  // 3 点」 next to 「都还不能估」, which reads as "enough already, still no number".
  // A structurally refused account (`NEVER_ACCUMULATES`, no empty-batch
  // leniency) has no share in the meter: it is counted as `accounts_refused` so
  // the difference against `counts.accounts` is a field, not a mystery.
  // A-23 (v1.2.0): pins whose quota card READ failed, with the vendor's own
  // error text. The text rides in `report.diagnostics` (`window_failed` +
  // detail, attached by reportbuild from the snapshot card) or, for a
  // hand-built report, on a `windows[]` entry's `error`. Either source is
  // enough to know the failure is a sign-in problem, not a young era.
  const cardErrorByPin = new Map();
  for (const w of (Array.isArray(report.windows) ? report.windows : [])) {
    if (w && w.pin && typeof w.error === 'string' && w.error) {
      if (!cardErrorByPin.has(w.pin)) cardErrorByPin.set(w.pin, w.error);
    }
  }
  for (const d of (Array.isArray(report.diagnostics) ? report.diagnostics : [])) {
    if (!d || !d.pin || d.code !== 'window_failed') continue;
    const text = typeof d.detail === 'string' && d.detail ? d.detail
      : (typeof d.error === 'string' && d.error ? d.error : null);
    if (text && !cardErrorByPin.has(d.pin)) cardErrorByPin.set(d.pin, text);
  }
  let best = { pin: null, intervals: 0, points: 0.0 };
  let tokensInEra = 0;
  let accounts = 0;
  let accumulating = 0;
  let refused = 0;
  let ready = 0;
  const withdrawn = [];
  for (const entry of monthly) {
    const progress = progressOf(entry);
    const block = {
      start: start.start,
      age_seconds: start.age_seconds,
      intervals: progress.intervals,
      points: progress.points,
      // B-3 (v0.5.3): the token total behind the valid intervals — labelled here
      // too, so no `sum_tokens` anywhere in the report is ambiguous
      sum_tokens: progress.sum_tokens,
      sum_tokens_basis: 'valid_intervals',
      ready: readyAt(progress, gate),
    };
    if (blocks) entry.epoch = block;
    // below the gate: withhold, always. Never `0`, never the old era's number.
    const had = entry.quota_month !== null && entry.quota_month !== undefined;
    let reasons = Array.isArray(entry.reasons) ? entry.reasons.slice() : [];
    // The pull certificate reconciles `total_reported` with the rows it read.
    // A certificate written *before* the epoch counts rows the estimator may not
    // see, so the count cannot reconcile and the estimator says
    // `snapshot_incomplete`. When (and only when) that is the whole story, the
    // account is waiting for the first era pull — one cadence away — and the
    // honest label is "accumulating", not "structurally impossible". A real
    // mismatch (rows missing under a valid certificate) keeps the error.
    if (certificatePreEpoch && reasons.includes('snapshot_incomplete')) {
      reasons = reasons.map((code) => (code === 'snapshot_incomplete'
        ? 'epoch_certificate_pending' : code));
    }
    // D-52 #1 (v0.5.6, QA Q-1): the rewrite is a fact about the *account's*
    // reasons, so it is written back here — before the eligibility branch.
    // 0.5.5 wrote it back only on the accumulating path, so a structurally
    // refused account kept the code the certificate had caused: on the real
    // board two cards said 「不可估 · 快照没有对账」 beside eight that said
    // 「积累中 · 纪元证书待更新」, which is exactly the one-wording rule broken by
    // an early `continue`. `snapshot_incomplete` is not this account's verdict
    // here; the pending certificate is, on every card alike.
    if (certificatePreEpoch) {
      entry.reasons = reasons.slice();
    }
    // An era batch with nothing in it produces structural-looking reasons as a
    // *consequence* (no rows → `primary_window_unusable`, `coverage_short_end`,
    // `too_few_calls`, `history_gap`…). Those are facts about the era, not about
    // the account, so they must not turn "waiting for data" into "cannot be
    // estimated". Only a rule that outlives the data keeps the account refused.
    //
    // D-52 #1 (v0.5.6, QA Q-1): a **pending certificate** makes the whole batch
    // provisional, so the leniency cannot be limited to a literally empty batch.
    // With a certificate written before the epoch we cannot tell "this account
    // has too little history" from "the batch that would say so is not certified
    // yet" — and the QA differential proved it: the same rows with an in-era
    // certificate lose the `snapshot_incomplete` and, on a non-empty batch, were
    // still refused by `primary_window_unusable`, which is the same era youth in
    // another word. Reasons a card alone decides (`no_quota_card`, `amount_window`,
    // `sliding_window`, `five_hour_window_excluded`) still refuse: an epoch must
    // never turn "this account has no month window" into "wait a while".
    const emptyBatch = progress.intervals === 0 && progress.points === 0
      && progress.sum_tokens === 0;
    const provisional = emptyBatch || certificatePreEpoch;
    // A-23: a FAILED card read (a `window_failed` reason, or a no-card
    // account whose card carries the vendor's error text) is outside the
    // empty-batch leniency AND outside the dropped-card waiting rule below:
    // signing in again is the fix, more sampling is not, so the honest
    // status is the estimator's refusal, never `accumulating`.
    const cardReadFailed = reasons.includes('window_failed')
      || cardErrorByPin.has(entry.pin);
    const blocked = cardReadFailed ? true : (provisional
      ? reasons.some((code) => NEVER_ACCUMULATES.has(code)
        && !EMPTY_BATCH_CONSEQUENCES.has(code))
      : reasons.some((code) => NEVER_ACCUMULATES.has(code)));    // an account whose card was dropped *because of the epoch* has no card yet
    // in this era — it is waiting for data, not unable to have any
    const waitingForCard = dropped.has(entry.pin);
    // The one question the aggregate asks of an account: could it ever have a
    // month number? `ok`/`accumulating` both say yes; a structural refusal says
    // no, and then the card's own reason is the whole answer (its `epoch` block
    // still shows what it read, it just does not speak for the meter).
    const eligible = cardReadFailed ? false : (!blocked || waitingForCard);
    if (!eligible) {
      // its own progress stays readable (`entry.epoch`) but it does not speak for
      // the meter, and `ready` is not a claim about it: an account that can never
      // hold a month number is never "ready" for one
      block.ready = false;
      refused += 1;
      continue;
    }
    accounts += 1;
    tokensInEra += progress.sum_tokens;
    const better = progress.intervals > best.intervals
      || (progress.intervals === best.intervals && progress.points > best.points);
    if (better) best = { pin: entry.pin ?? null, ...progress };
    // a number that stands: nothing to relabel, and nothing to withhold. Cheap
    // cross-check below (`ready` vs the statuses) keeps the two definitions from
    // drifting apart unnoticed.
    if (block.ready && entry.status === 'ok') {
      ready += 1;
      continue;
    }
    if (had) withdrawn.push(entry.pin);
    entry.status = 'accumulating';
    entry.quota_month = null;
    entry.quota_month_low = null;
    entry.quota_month_high = null;
    entry.confidence = 'none';
    entry.confidence_kind = 'none';
    entry.reference_only = true;
    entry.method = 'none';
    entry.reasons = ['epoch_accumulating',
      ...reasons.filter((code) => code !== 'epoch_accumulating')];
    accumulating += 1;
  }
  if (withdrawn.length) {
    // the gate overrode a published number: that is a defect somewhere upstream
    // (the estimator's gates and this gate disagree), so it is recorded, and the
    // derived model shares are withdrawn with the account number they came from
    const diags = Array.isArray(report.diagnostics) ? report.diagnostics : [];
    diags.push({
      code: 'epoch_gate_withdrew_number', level: 'warn',
      detail: `below the epoch gate but estimated anyway: ${withdrawn.join(', ')} — their `
        + 'model shares are withdrawn with the account number (A-11)',
    });
    report.diagnostics = diags;
    const pins = new Set(withdrawn);
    for (const model of Array.isArray(report.models) ? report.models : []) {
      if (!pins.has(model.pin)) continue;
      model.monthly_share = null;
      model.monthly_share_low = null;
      model.monthly_share_high = null;
      model.account_monthly_quota = null;
      model.monthly_share_band_withdrawn = 'epoch_accumulating';
      model.reference_only = true;
      const reasons = Array.isArray(model.reasons) ? model.reasons.slice() : [];
      if (!reasons.includes('epoch_accumulating')) model.reasons = ['epoch_accumulating', ...reasons];
    }
  }
  const counts = report.meta && report.meta.counts;
  // F-1 (v0.5.4): one expression defines both numbers. `accounts_ready` is how
  // many accounts hold a month number right now — the same set
  // `counts.accounts_estimable` counts — so "the aggregate says enough, no
  // account has a number" is not a state the report can be in. The gate count is
  // kept as the cross-check, not as the definition: an account with a standing
  // number has necessarily cleared 3/3 (the estimator's own gate is stricter).
  const estimableNow = monthly.filter((m) => m.status === 'ok').length;
  // Only on the store-backed path: `blocks: false` is the CLI/reference shape,
  // which must stay key-for-key identical to the Python report (SPEC B-7).
  if (blocks && ready !== estimableNow) {
    const diags = Array.isArray(report.diagnostics) ? report.diagnostics : [];
    diags.push({
      code: 'epoch_ready_disagrees_with_status', level: 'warn',
      detail: `${ready} account(s) cleared the 3/3 epoch gate but ${estimableNow} hold a `
        + 'month number — the two are one fact (A-11/F-1); the number count is published',
    });
    report.diagnostics = diags;
  }
  if (counts) {
    // recomputed either way: `reference_only` accounts are not `estimable`, and
    // below the gate nothing is
    counts.accounts_estimable = estimableNow;
    counts.accounts_reference_only = monthly
      .filter((m) => m.status === 'ok' && m.reference_only).length;
    if (blocks) counts.accounts_accumulating = accumulating;
  }
  if (blocks) report.epoch = {
    ...start,
    // the best-off account: intervals and points are a pair from one series, so
    // the meter can be read (see the note where `best` is declared)
    intervals: best.intervals,
    points: best.points,
    // B-3 (v0.5.3): `sum_tokens` is **not** "all tokens in the era" — it is the
    // token total behind the valid interval segments the estimate rests on, and
    // on the real host that was 583,857 against 108,941,801 in the table (186x).
    // The field keeps its meaning and now says it, and the store's own total is
    // published beside it under a name that cannot be mistaken for it.
    sum_tokens: tokensInEra,
    sum_tokens_basis: 'valid_intervals',
    era_rows: eraTokens ? eraTokens.rows : null,
    era_tokens_total: eraTokens ? eraTokens.tokens_total : null,
    era_tokens_io: eraTokens ? eraTokens.tokens_io : null,
    era_tokens_basis: eraTokens ? 'all_rows_in_store' : null,
    // the cards the meter stands for, plus why the other cards are not in it:
    // `accounts + accounts_refused` is every card in the report
    accounts,
    accounts_ready: estimableNow,
    accounts_accumulating: accumulating,
    accounts_refused: refused,
    // F-1 (v0.5.4): `ready` answers the same question the cards answer — "does at
    // least one account hold a month number in this era?" — and not "has the
    // best pair cleared 3/3?". The two were allowed to disagree, and on the real
    // host `ready: true` sat beside `accounts_estimable: 0`.
    ready: estimableNow > 0,
  };
  return {
    accumulating, ready: estimableNow, refused, withdrawn, gate, best_pin: best.pin,
  };
}
