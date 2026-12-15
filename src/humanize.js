// Codes → sentences a person can act on.
//
// The estimator's vocabulary is exact and it is also unreadable: a card that
// says `rate_unstable` and `instance_dispersion` tells a user nothing about the
// one question the panel exists to answer — "how many tokens do I get this
// month, and can I trust it?". So the first two layers of the panel never show
// a code; they show these sentences. The codes stay, unchanged and with their
// own Chinese notes, in the card's technical details (`render.js` layer 3).
//
// Rules this module keeps:
//   * it never invents a number: every sentence is a reading of fields the
//     estimator already published (status, reference_only, reasons, stability,
//     consistency, the basis window's own tokens and percentage);
//   * a code with no curated sentence is not dropped and not shown raw: it
//     becomes one honest generic clause plus a count, and the code itself is
//     still printed in the details;
//   * it is pure: strings in, strings out. No DOM, no files, so the page and a
//     test see the same sentence.

import { DEFAULT_CONFIG } from './config.js';
import { humanTokens, pyFixed, pyPercent, pyRound } from './time.js';

/** The three badges. Green / amber / grey — never a fourth. */
export const TRUST = {
  trusted: '可信',
  reference: '参考',
  unknown: '不可估',
};

/**
 * Which badge a card carries.
 *
 * 可信   the estimator published a number and did not mark it `reference_only`
 * 参考   a number exists, but the estimator itself says it is only for
 *        orientation (`reference_only` — conflict, unstable rate, assumed
 *        normalisation). The number is still the estimator's number.
 * 不可估 no number at all. Not zero, not "—".
 */
export function trustOf(monthly) {
  if (!monthly || monthly.status !== 'ok') return 'unknown';
  return monthly.reference_only ? 'reference' : 'trusted';
}

/** How the account is paid for, from the windows it actually declares. */
export function billingOf(account = {}, windows = []) {
  const names = windows.map((w) => String(w.name || ''));
  const credits = names.some((n) => n.toLowerCase().includes('credits'));
  const percentage = names.some((n) => ['Month', '7 days', '5 hours'].includes(n));
  const bits = [];
  if (percentage) bits.push(credits ? '订阅额度 · 另有 credits 窗口' : '订阅额度');
  else if (credits) bits.push('按量额度（credits）');
  else bits.push('没有额度窗口');
  if (account.on === false) bits.push('已停用');
  return bits.join(' · ');
}

/** `Month` / `7 days` / `5 hours` … in the panel's words. */
export function windowZh(name) {
  switch (name) {
    case 'Month': return '30 天';
    case '7 days': return '7 天';
    case '5 hours': return '5 小时';
    case 'Credits': return '额度（credits）';
    case 'Extra credits': return '额外额度（credits）';
    case 'Total credits': return '总额度（credits）';
    default: return name ? String(name) : '未知窗口';
  }
}

/**
 * One code, one short clause (layers 1 and 2). No snake_case, no English.
 * `null` means "no curated sentence" — the caller decides how to say that.
 */
const PHRASES = {
  rate_unstable: '期内快慢不一',
  instance_dispersion: '历史窗口之间不太一致',
  normalisation_assumed: '月总额度按窗口倍数换算（换算口径）',
  consistency_conflict: '区间法和整窗法对不上',
  cap_changed: '期间限额被改过',
  no_quota_card: 'magpie 拿不到这个账号的额度百分比（没有额度卡）',
  amount_window: '额度是按 credits 记的，不是 token 百分比',
  no_interval_source: '没有能对上的使用流水',
  window_failed: '窗口读取失败',
  window_failed_no_source: '窗口读取失败，也没有区间来源',
  reading_unknown: '窗口没有读数',
  sliding_window: '这个窗口是滑动的，没法当整月额度',
  five_hour_window_excluded: '这个账号最长的窗口是滑动的 5 小时速率窗口',
  primary_window_unusable: '最长窗口不可估，不拿短窗口硬凑',
  short_window_insufficient: '短窗口样本不足，×倍数会把误差一起放大',
  boundary_wide: '误差带太宽，只能给上界',
  f_below_floor: '用得还太少（不到 5%），百分比的小数误差会被放大',
  f_zero: '这个窗口没有消耗',
  too_few_calls: '调用次数太少',
  too_few_intervals: '可用区间数量不够',
  interval_insufficient: '区间样本不足',
  no_dominant_interval: '区间里没有单一模型主导',
  coverage_short: '日志没有覆盖到窗口起点',
  coverage_short_end: '日志没有接到读数时刻',
  history_gap: '历史序列没有覆盖窗口起点',
  start_stale: '窗口起点早于窗口最大长度',
  not_read_since_reset: '读数早于这次重置',
  instance_inconsistent: '窗口起点和重置不属于同一实例',
  sum_delta_low: '区间里的占用幅度太小',
  snapshot_incomplete: '快照没有对账',
  // v0.5.3 / B-1: counted in the reconciliation, kept out of the estimate
  epoch_rows_excluded: '有几行早于数据纪元：算进对账，不参与估算',
  pagination_unverified: '这次的分页覆盖不足',
  pagination_incomplete: '分页计数没有对账',
  model_exceeds_account: '模型数字超过账号额度，已撤回',
  model_four_way_conflict: '模型几种口径互相冲突',
  no_samples_in_basis_window: '这个窗口里没有该模型的样本',
  cap_step_cleared: '一次大步跌幅经复核是真实消耗',
  only_7_days: '最长只有 7 天窗口',
  only_Month: '最长只有 30 天窗口',
  // D-30: the method is published beside the band, never inside it
  method_sensitivity_wide: '换窗口长度的结论相差较大，这个数只能当参考（误差带不含方法敏感性）',
  method_sensitivity_very_wide: '换窗口长度的结论相差过大，这个数只是参考量级',
  no_valid_anchors: '这个窗口长度下没有足够的样本可算',
  crosses_reset: '这一档会跨窗口重置，作废（不折算、不进中位数）',
  insufficient_samples: '这一档每个位置的样本都不够（区间数或占用幅度不够）',
  crosses_reset_and_insufficient: '这一档既跨窗口重置、样本也不够，作废',
  method_sensitivity_ok: '换窗口长度结论一致',
  band_excludes_point: '误差带原本不含点估计，已按点估计放宽',
  // D-35 #2 / C-6: a code that reaches a card must have a sentence here as well
  // as a note in `render.js` — the two layers answer the same question at
  // different depths, and a code with only one of them is half-translated.
  model_batch_mix_differs: '这个模型的占比与区间批次相差超过 0.5%，只作参考',
  account_without_quota_card: '这个账号没有任何额度卡',
  cap_step_cleared: '一次大跌幅经复核是真实消耗，已计入',
  cap_suspect_checked: '大跌幅经两段规则复核后仍按真实消耗计入',
  history_unjoined: '这条历史序列没能和账号对上，已忽略',
  history_unjoined_total: '有历史序列没能和账号对上，已忽略',
  interval_edges_dropped: '有区间边落在日志外或没有 token，未计入',
  log_starts_after_request: '日志起点晚于请求区间，头部是短计数',
  period_bounds_rejected: 'period 与请求区间对不上，按区间过滤',
  quota_duplicate_card: '同一账号读到多张额度卡，用的是最新那张',
  // v0.5.2 / A-11 / D-49: the epoch gate. `epoch_accumulating` is a *card*
  // reason (layer 1/2 print this sentence, never the code); the second is a
  // diagnostic that says the gate had to withdraw a number — an upstream defect
  // made visible instead of a silently missing figure.
  epoch_accumulating: '纪元刚开始，还没攪够 3 个区间 / 3 个百分点',
  epoch_gate_withdrew_number: '纪元内的证据不够，已把数字撑回「积累中」',
  row_dedupe: '跨页重复的流水行已去重',
  row_duplicate_k: '同一个 k 的重复行已丢弃',
  row_dedupe_mismatch: '去重计数与快照记录的重复数不一致',
  rows_attributed_sole: '有流水只因该提供商只有一个账号才归属',
  rows_attributed_sole_tokens: '按单账号兜底归属的行里的 in+out token',
  rows_unattributed: '有流水无法归属到任何账号，未计入',
  window_conflict: '这个账号的声明窗口互相矛盾，两个数并排不平均',
  window_saturated: '窗口已读满 100%，这个数只作参考',
};

/** Does this layer have a curated sentence for that code? (C-6's test) */
export function hasReasonPhrase(code) {
  if (typeof code !== 'string' || !code) return false;
  if (code.startsWith('only_')) return Boolean(onlyPhrase(code));
  return Object.prototype.hasOwnProperty.call(PHRASES, code);
}

/** The three window lengths, in the panel's words. Fixed by D-27. */
export const SENSITIVITY_ZH = { 1: '1 天', 7: '7 天', 14: '14 天' };

/**
 * "1 天 / 7 天两种窗口长度" — the spans this window actually allows (D-32 #1),
 * never the whole ruling list when half of it cannot be filled.
 */
export function spanDaysLabel(windows = []) {
  const days = windows.map((w) => (w && w.days !== undefined ? w.days : null))
    .filter((d) => d !== null);
  if (!days.length) return '窗口长度';
  return days.map((d) => SENSITIVITY_ZH[d] || `${d} 天`).join(' / ');
}

export function spanLabel(windows = []) {
  const n = (windows || []).filter((w) => w && w.days !== undefined).length;
  if (!n) return '能给出数字的窗口长度';
  const count = { 1: '一', 2: '两', 3: '三' }[n] || String(n);
  return `${spanDaysLabel(windows)}${count}种窗口长度`;
}

/**
 * The one sentence the method-sensitivity block exists for (D-27).
 *
 * QA measured the same data at 0.55B-6.82B on a 1-day window and 1.69B-4.26B on
 * 14 days, so "5.44B +-0.27%" was false precision: the *method* moves the answer
 * far more than the reading does. The sentence says that in one line, and says
 * which of the two is bigger — the ratio comes from the estimator
 * (`sensitivity.ratio`), it is never recomputed here.
 */
export function sensitivityText(sens = {}) {
  if (sens === null || sens === undefined) return null;
  const windows = sens.windows || [];
  if (!windows.length) return null;
  const valid = windows.filter((w) => w && w.quota_month !== null
    && w.quota_month !== undefined);
  if (!valid.length) {
    return '没有任何一档窗口长度能给出数字（跨重置或样本不足），'
      + '方法敏感性无从谈起；发布带只反映这次读数的精度。';
  }
  const ratio = Number(sens.ratio_median);
  // D-36 #1: one span is not a method comparison. The span that still has
  // samples must not have its own spread quoted as the method's uncertainty,
  // and the ruled sentence is used verbatim.
  if (valid.length < 2 || !Number.isFinite(ratio)) {
    return '只有 1 种窗口长度能给出数字，算不出方法差异。';
  }
  if (ratio <= 1.0) {
    return `${spanLabel(windows)}的结论一致，方法本身不是不确定性的来源。`;
  }
  // D-30: the sentence quotes the ratio of the point estimates, and says the
  // extreme ratio beside it — v0.4.0 said "结论相差 11.85 倍", which was the
  // spread of the anchor positions, not the effect of choosing a window.
  const extremes = Number(sens.ratio_extremes);
  const tail = Number.isFinite(extremes) && extremes > ratio
    ? `（极值 ${pyFixed(extremes, 1)} 倍，即两档最远锚点之比）` : '';
  // P3-2 (D-36 #4): "结论相差约 1.2 倍" left the reader to guess *what* differs —
  // the point estimates, the bands, or the wording. The sentence says the number
  // is the ratio of the spans' **point estimates** (their medians), which is
  // exactly what `ratio_median` carries (D-30).
  return `换窗口长度时，点估计中位数之比为 ${pyFixed(ratio, 1)} 倍${tail}；`
    + '误差带只写这次读数的精度，方法敏感性单列，不并进带里（D-30）。';
}

/**
 * The three rows of the sensitivity block (layer 3 only).
 *
 * `halfWidth` is how far the span's own answers spread around its median — that
 * is the "+-X" a reader sees, and it is the span's real spread, not a fraction
 * of the point. A span whose samples are too few has no number and says why
 * instead (`reason`), which the renderer turns into a code's Chinese gloss.
 */
export function sensitivityRows(sens = {}) {
  const windows = (sens && sens.windows) || [];
  return windows.map((w) => {
    const point = w && w.quota_month !== null && w.quota_month !== undefined
      ? Number(w.quota_month) : null;
    const low = w && w.low !== null && w.low !== undefined ? Number(w.low) : null;
    const high = w && w.high !== null && w.high !== undefined ? Number(w.high) : null;
    return {
      days: w && w.days,
      label: SENSITIVITY_ZH[w && w.days] || `${w && w.days} 天`,
      quotaMonth: point,
      low,
      high,
      halfWidth: point !== null && low !== null && high !== null ? (high - low) / 2 : null,
      n: w && w.n,
      // D-32 #2: the three buckets that have to add up to anchors_total
      skippedInsufficient: w && w.skipped_insufficient !== undefined
        ? Number(w.skipped_insufficient) : 0,
      anchorsTotal: sens && sens.anchors_total !== undefined
        ? Number(sens.anchors_total) : null,
      sumDelta: w && w.sum_delta,
      cv: w && w.cv !== undefined ? w.cv : null,
      crossedResets: w && w.crossed_resets ? Number(w.crossed_resets) : 0,
      reason: w && w.reason ? w.reason : null,
    };
  });
}

/**
 * B-9, one sentence: what the month quota is actually made of.
 *
 * The headline counts cache reads (D-24), and on the real accounts they are
 * ~96% of the volume. "5.44B tokens/month" then reads as "5.44B tokens of new
 * output" to anyone who is not told otherwise — off by more than an order of
 * magnitude. The percentage comes from the report's own `basis_mix`.
 */
export function cacheReadSentence(share) {
  const v = Number(share);
  if (!Number.isFinite(v) || v <= 0) return null;
  return `月额度里约 ${Math.round(v * 100)}% 是缓存读取（cache_read），`
    + '它衡量的是「能过多少上下文」，不是「能产出多少新内容」。';
}

/** The four fields, as a line: used where a reader wants the mix, not the share. */
export function basisMixText(mix = {}) {
  if (!mix || mix.total === undefined || mix.total === null) return null;
  return `输入 ${humanTokens(mix.in)} · 输出 ${humanTokens(mix.out)} · `
    + `缓存读取 ${humanTokens(mix.cache_read)} · 缓存写入 ${humanTokens(mix.cache_write)}`;
}

/** The `only_<window>` family, in words. */
function onlyPhrase(code) {
  if (!code.startsWith('only_')) return null;
  const rest = code.slice('only_'.length);
  if (rest === '7_days') return '最长只有 7 天窗口';
  if (rest === 'Month') return '最长只有 30 天窗口';
  if (rest === '5_hours') return '最长只有 5 小时窗口';
  return '只有这一个窗口能估';
}

/**
 * Why a live reading failed, in the words layers 1 and 2 may use (SPEC C-6: no
 * codes there). The codes are the ones `fetch.js` throws, and an unknown one
 * still gets an honest generic sentence — the code itself stays in `/health`
 * and in the event log, where a reader who wants it can find it.
 */
export function liveFailurePhrase(code, { raw = false } = {}) {
  const words = {
    rate_limited: '供应商限流（HTTP 429）',
    server_error: '供应商或网关 5xx',
    network: '连不上网关',
    timeout: '网关超时',
    http_401: '网关拒绝了这个密钥（401）',
    http_403: '网关拒绝访问（403）',
    bad_json: '网关回了不是 JSON 的内容',
    bad_shape: '网关回的结构不认识',
    period_not_honoured: '网关没有按请求的区间回话',
    budget_exceeded: '这一轮的时间预算用完了',
  };
  if (!code) return '原因没有记下来';
  const known = words[String(code)];
  if (known) return known;
  // v0.5.5 (C-6): an unknown code is still not printed to a reader. It stays
  // in `/health`, the event log and the ⓘ fold — which asks for `raw: true`
  // because a code belongs in a technical detail, not in the first line.
  return raw ? `读取失败（${String(code)}）` : '读取失败（详情见 ⓘ）';
}

/** A short Chinese clause for a code, or null when it has none yet. */
export function reasonPhrase(code) {
  if (!code) return null;
  return PHRASES[code] || onlyPhrase(String(code));
}

/**
 * The previous window instance's own number, for a card that has none.
 *
 * When a 7-day window rolls over, the new instance starts at 0%, so the card
 * correctly says 「不可估」 (D-8: only the current instance is measured — the last
 * period must never pass for this one). What the reader experiences is the
 * number they were reading a minute ago disappearing, which looks like a
 * broken install. So the number comes back *as what it is*: the previous
 * instance's estimate, labelled as such, from evidence the estimator already
 * publishes — `interval.instance_series` keeps every instance, including the
 * ones that are no longer current.
 *
 * Five rules keep it honest:
 *   * the caller only asks for an account with no number of its own;
 *   * `current_instance` must be named — without it, "previous" is a guess;
 *   * the basis window must have a month multiplier (a 5-hour rate is not a
 *     period quota, D-13), so a rate is never dressed up as a period quantity;
 *   * the previous instance must itself have been able to produce a published
 *     number (its own n >= interval_min_count and ΣΔ >= interval_sum_delta_floor):
 *     the line restores the number that disappeared, it does not invent one
 *     that was never shown;
 *   * the value is that instance's own ΣT/ΣΔ × the same multiplier, returned
 *     here and never written into `monthly.quota_month`.
 */
export function previousInstanceOf(monthly = {}, options = {}) {
  const iv = monthly.interval;
  if (!iv || !Array.isArray(iv.instance_series) || !iv.instance_series.length) return null;
  const current = iv.current_instance;
  if (!current || iv.scope !== 'current_instance') return null;
  const mult = monthly.source_mult;
  if (mult === null || mult === undefined) return null;
  const minN = options.intervalMinCount ?? DEFAULT_CONFIG.interval_min_count;
  const minDelta = options.intervalSumDeltaFloor ?? DEFAULT_CONFIG.interval_sum_delta_floor;
  const older = iv.instance_series
    .filter((g) => g && g.instance && g.instance < current
      && g.whole !== null && g.whole !== undefined
      && Number(g.n) >= minN && Number(g.sum_delta || 0) >= minDelta)
    .sort((a, b) => (a.instance < b.instance ? 1 : -1));
  if (!older.length) return null;
  const g = older[0];
  return {
    instance: g.instance,
    resets_at: g.instance,
    n: g.n,
    sum_delta: g.sum_delta,
    sum_tokens: g.sum_tokens,
    whole: g.whole,
    mult,
    quota_month: g.whole * mult,
    source_window: monthly.source_window ?? monthly.basis_window ?? null,
  };
}

/** `2026-12-11T02:02:10Z` → `12月11日` (or `2025年12月11日` outside this year). */
export function resetDayText(iso, tzOffsetMinutes, nowMs = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const off = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : -new Date().getTimezoneOffset();
  const d = new Date(t + off * 60_000);
  const today = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + off * 60_000);
  const day = `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
  return d.getUTCFullYear() === today.getUTCFullYear()
    ? day : `${d.getUTCFullYear()}年${day}`;
}

/**
 * The one gray line: `上一期约 20.19M（12月11日重置，仅供参考）`.
 *
 * It always carries 「上一期」 and the reset instant, and it never says 「本期」.
 * `null` when even the reset date cannot be read — a note without a time is a
 * number without a period, which is exactly what this line exists to avoid.
 */
export function previousInstanceText(prev, options = {}) {
  if (!prev) return null;
  const day = resetDayText(prev.resets_at, options.tzOffsetMinutes, options.nowMs);
  if (!day) return null;
  return `上一期约 ${humanTokens(prev.quota_month)}（${day}重置，仅供参考）`;
}

/**
 * The order in which an unestimable account explains itself: the reason that
 * actually stops the estimate first, then the lesser ones.
 */
const PRIMARY_ORDER = [
  'no_quota_card',
  'amount_window',
  'five_hour_window_excluded',
  'primary_window_unusable',
  'sliding_window',
  'no_interval_source',
  'window_failed',
  'window_failed_no_source',
  'reading_unknown',
  'snapshot_incomplete',
  'sum_delta_low',
  'too_few_intervals',
  'interval_insufficient',
  'f_below_floor',
  'too_few_calls',
  'coverage_short',
  'history_gap',
];

/** The one sentence an unestimable card says instead of a number. */
export function primaryReasonPhrase(reasons = [], monthly = {}) {
  const list = Array.isArray(reasons) ? reasons : [];
  for (const code of PRIMARY_ORDER) {
    if (list.includes(code)) {
      const phrase = reasonPhrase(code);
      if (phrase) return phrase;
    }
  }
  for (const code of list) {
    const phrase = reasonPhrase(code);
    if (phrase) return phrase;
  }
  // a new code is not a reason to be silent — and not a reason to print it raw
  return list.length
    ? `这个账号现在给不出数字（有 ${list.length} 项原因）`
    : '这个账号现在给不出数字（暂时没有可用的估算数据）';
}

/** Up to three reliability clauses, most decisive first (layer 2, line 4). */
export function reliabilityPhrases(monthly = {}) {
  const reasons = Array.isArray(monthly.reasons) ? monthly.reasons : [];
  const out = [];
  const stab = monthly.stability || {};
  if (stab.verdict && stab.verdict !== 'stable' && (reasons.includes('rate_unstable') || stab.reason === 'rate_unstable')) {
    out.push(`期内速率不稳（前后半段相差 ${pyFixed(stab.ratio, 2)} 倍）`);
  }
  if (reasons.includes('instance_dispersion')) {
    out.push('不同时段的用量有差异');
  }
  if (reasons.includes('too_few_intervals') || reasons.includes('interval_insufficient')) {
    out.push('可用区间数量不多');
  }
  if (reasons.includes('cap_changed')) {
    out.push('期间限额被改过，那一段没算进去');
  }
  if (reasons.includes('consistency_conflict')) {
    out.push('区间法和整窗法对不上，两个数都保留');
  }
  if (!out.length) out.push('良好：样本够、期内速率平稳');
  return out.slice(0, 3);
}

/**
 * The ×N conversion, said as a conversion unit and not as a doubt (D-23).
 *
 * The 7-day quota is multiplied by 5 because a subscription month holds four
 * whole weeks plus the days left over, and the last period can hit the same
 * per-window ceiling in those days as in a full one. So ×5 is a *unit*, not an
 * estimate: nothing here suggests the 7-day rate stands for a month.
 */
export function monthMultiplierText(basisWindow, mult) {
  const m = Number(mult);
  if (!Number.isFinite(m) || m === 1) return null;
  const why = basisWindow === '7 days' && m === 5
    ? '4 周 28 天 + 剩余天数按同一上限再计一期'
    : '按同一窗口上限累计';
  return `月总额度 = ${windowZh(basisWindow)}额度 × ${m}（${why}）`;
}

/** The sentence along the bottom of a collapsed card (layer 1). */
export function headlineSentence(monthly = {}, { mult = null, reliability = [] } = {}) {
  const trust = trustOf(monthly);
  // A-11 / D-49: an account inside a young epoch has no number *yet*, and the
  // reason is not a defect — it is "we are counting from the go-live".
  if (monthly.status === 'accumulating') return accumulationSentence(monthly);
  if (trust === 'unknown') return primaryReasonPhrase(monthly.reasons, monthly);
  const value = humanTokens(monthly.quota_month);
  const bits = [];
  if (monthly.normalisation_assumed) {
    const m = Number(mult ?? monthly.source_mult);
    const basis = windowZh(monthly.basis_window);
    bits.push(Number.isFinite(m) && m !== 1
      ? `换算口径：${basis}额度 × ${m}（不是速率外推）`
      : `按 ${basis}窗口换算`);
  }
  const first = reliability.find((r) => !r.startsWith('良好'));
  if (first) bits.push(first);
  else if (monthly.reference_only) bits.push('只作参考');
  return bits.length
    ? `按当前用量推算，月额度约 ${value}；${bits.join('；')}。`
    : `按当前用量推算，月额度约 ${value}；期内速率平稳。`;
}

/**
 * Layer 2 for an account that has a number: four things worth a sentence.
 * Returned as `[{label, text}]`; a line whose evidence is absent is absent.
 */
export function whyLines(monthly = {}, windows = []) {
  const out = [];
  const mult = Number(monthly.source_mult) || 1;
  const basis = windows.find((w) => w.name === monthly.basis_window && w.status === 'ok')
    || windows.find((w) => w.name === monthly.basis_window) || null;
  if (basis && basis.used_pct !== null && basis.used_pct !== undefined) {
    const when = monthly.basis_window === 'Month' ? '本月' : `这 ${windowZh(monthly.basis_window)}`;
    // the "used" amount is stated in the same basis as the headline (D-24):
    // 165.45M of in+out beside a 5.44B quota would read as a broken sum
    const tokens = basis.tokens_total === null || basis.tokens_total === undefined
      ? null : humanTokens(basis.tokens_total);
    const pct = pyPercent(Number(basis.used_pct) / 100, 1);
    out.push({
      label: '用量',
      text: tokens
        ? `${when}已用 ${tokens}，占用了 ${pct}`
        : `${when}占用了 ${pct}`,
    });
  }
  if (monthly.basis_window) {
    const line = monthMultiplierText(monthly.basis_window, mult);
    out.push({
      label: '窗口',
      text: line || `用的是 ${windowZh(monthly.basis_window)}窗口`,
    });
  }
  const ivWhole = monthly.interval ? monthly.interval.whole : null;
  const con = monthly.consistency || {};
  const wholeWhole = con.window_method_whole;
  if (ivWhole !== null && ivWhole !== undefined && wholeWhole !== null && wholeWhole !== undefined) {
    const a = humanTokens(ivWhole * mult);
    const b = humanTokens(wholeWhole * mult);
    const agree = con.verdict === 'agree';
    out.push({
      label: '对账',
      text: agree
        ? `区间法与整窗法：${a} vs ${b}（一致）`
        : `区间法与整窗法：${a} vs ${b}（不一致，相差 ${pyFixed(con.ratio, 2)} 倍；以区间法为主，整窗法留在技术细节）`,
    });
  }
  out.push({ label: '可靠性', text: reliabilityPhrases(monthly).join('；') });
  return out;
}

/**
 * Layer 2 for an account with no number: why not, in at most three sentences,
 * and one line that keeps "no number" from being read as zero.
 */
export function unestimableWhy(monthly = {}) {
  const reasons = Array.isArray(monthly.reasons) ? monthly.reasons : [];
  // A-11 / D-49: an account waiting for the epoch to fill up is not "unestimable"
  // — it is "not enough data yet, and here is how much is missing". It must not
  // say "没有数字：不可估不是 0" either, because that sentence is about an
  // account that will *never* have a number.
  if (monthly.status === 'accumulating') {
    return [accumulationSentence(monthly)];
  }
  const phrases = [];
  for (const code of reasons) {
    const phrase = reasonPhrase(code);
    if (phrase && !phrases.includes(phrase)) phrases.push(phrase);
  }
  const lines = phrases.length <= 3
    ? phrases.slice()
    : [...phrases.slice(0, 2), `另有 ${reasons.length - 2} 项原因`];
  if (phrases.length < reasons.length && phrases.length <= 3) {
    lines.push(`另有 ${reasons.length - phrases.length} 项原因`);
  }
  if (!lines.length) lines.push('暂时没有可用的估算数据');
  lines.push('这里没有数字：不可估不是 0，也不是「这个月没有额度」。');
  return lines;
}

/**
 * Layer 2 for an account that is waiting for the epoch: three lines, no codes.
 *
 * It answers the two questions the card raises — "since when?" and "how much
 * longer?" — and the third line is the one rule that must not be mistaken: the
 * old era's readings are still in the database, and they are not counted.
 */
export function accumulationWhy(monthly = {}, options = {}) {
  const epoch = monthly.epoch || null;
  const out = [];
  const when = epochWhenText(epoch, options);
  if (when) out.push({ label: '纪元', text: `${when} 开始（只算这之后的数据，见 ⓘ）` });
  const points = epoch ? Number(epoch.points) : null;
  const intervals = epoch ? Number(epoch.intervals) : null;
  const basis = monthly.source_window ? `用的是 ${windowZh(monthly.source_window)}窗口` : null;
  if (Number.isFinite(points) && Number.isFinite(intervals)) {
    out.push({
      label: '已攒',
      text: `有效区间 ${intervals} 个，占用合计 ${pyFixed(points, 1)} 点`
        + (basis ? `；${basis}` : ''),
    });
  }
  out.push({
    label: '门槛',
    // D-57 (v0.5.7): one valid interval with ΣΔ>0 publishes a number. The old
    // "3 个区间且 3 点" line is gone from every layer (SPEC A-12).
    text: '只要有 1 个有效区间且占用大于 0 就出数，样本少会标「仅参考」；'
      + '纪元之前的数据留在库里做对照，不参与估算，也不拿来占位。',
  });
  return out;
}

/** Is this account waiting for the data epoch to fill up (A-11)? */
export function isAccumulating(monthly) {
  return Boolean(monthly && monthly.status === 'accumulating');
}

/** `已累计 1.0 点（1 区间、占用>0 即出数）` — D-57's gate in words. */
export function epochProgressText(epoch, gate = null) {
  if (!epoch) return null;
  const points = Number(epoch.points);
  if (!Number.isFinite(points)) return null;
  // Whole points print as wholes (v0.5.4): `已累计 0.0 点` reads like a measured
  // zero with a precision behind it, while the fact is "nothing has accumulated
  // yet". One decimal stays on a real fraction (`5.5`).
  const shown = pyRound(points, 1);
  const value = Number.isInteger(shown) ? String(shown) : pyFixed(shown, 1);
  // D-57: no more "需 3 点" anywhere (SPEC A-12). A positive `gate` (an
  // operator's stricter movement floor) is still named; the built-in gate has
  // no point floor, so the sentence states the real rule instead.
  const need = gate === null || gate === undefined ? 0 : Number(gate);
  const rule = need > 0
    ? `需 ${pyFixed(need, 0)} 点`
    : '1 个有效区间、占用>0 即出数';
  return `已累计 ${value} 点（${rule}）`;
}

/**
 * "since when, and how long ago": `12月7日 09:42（95 分钟前）`.
 *
 * A negative `age_seconds` (a `dataSince` in the future) is not smoothed into
 * "0 分钟前": it says the epoch has not started, which is exactly what is
 * happening when every account is accumulating against a date that has not
 * arrived yet.
 */
export function epochWhenText(epoch, { tzOffsetMinutes, nowMs } = {}) {
  if (!epoch || !epoch.start) return null;
  const clock = clockText(epoch.start, tzOffsetMinutes);
  const day = resetDayText(epoch.start, tzOffsetMinutes, nowMs);
  const when = [day, clock].filter(Boolean).join(' ');
  const age = Number(epoch.age_seconds);
  if (!Number.isFinite(age)) return when || null;
  if (age < 0) return `${when}（纪元还没到）`;
  const minutes = Math.round(age / 60);
  const ago = minutes < 60 ? `${minutes} 分钟前` : `${pyFixed(minutes / 60, 1)} 小时前`;
  return `${when}（${ago}）`;
}

/**
 * The panel's first line, when an epoch is in force (SPEC A-11 #5).
 *
 * 「纪元 12月7日 09:42 开始（95 分钟前），已累计 2.3 点 / 需 3 点（4 个账号在积累）」
 * — the number is the aggregate progress (`report.epoch`: the eligible account
 * closest to the gate, never a sum, never a structurally refused account) and
 * the gate that applies to **each** account. The old sentence said 「合计…每账号需」
 * and could stand next to 「都还不能估」 on the real host: 5.53 points from
 * `vendor-a/acc-1`, which has no month window at all. F-1 (v0.5.4) makes that
 * combination impossible (the aggregate only counts accounts that can produce a
 * month number) and the parenthetical says how many are still accumulating, so
 * the line reads as a progress report instead of a promise.
 */
export function epochLineText(epoch, options = {}) {
  if (!epoch) return null;
  const when = epochWhenText(epoch, options);
  if (!when) return null;
  // F-1: a meter with nobody on it promises progress that cannot happen. If
  // every card is structurally refused (no percentage window at all), the line
  // says that instead of printing a 0 / 3 that will never move.
  const accounts = Number(epoch.accounts);
  const refused = Number(epoch.accounts_refused) || 0;
  if (accounts === 0 && refused > 0) {
    return `纪元 ${when} 开始，${refused} 个账号都出不了月额度（各自的卡上写着原因）`;
  }
  const progress = epochProgressText(epoch, options.gate ?? null);
  if (!progress) return `纪元 ${when} 开始`;
  const waiting = Number(epoch.accounts_accumulating);
  const tail = Number.isFinite(waiting) && waiting > 0 ? `（${waiting} 个账号在积累）` : '';
  return `纪元 ${when} 开始，${progress}${tail}`;
}

/**
 * One account's accumulation sentence (layer 1).
 *
 * No number, no zero, no old era: how far the epoch has come for *this* account
 * and what is still missing. Both halves of the gate are named, because "1 point"
 * alone would claim the account is close when it also lacks intervals.
 */
export function accumulationSentence(monthly = {}) {
  const epoch = monthly.epoch || null;
  const points = epoch ? Number(epoch.points) : null;
  const intervals = epoch ? Number(epoch.intervals) : null;
  // D-57 (v0.5.7): the gate is one valid interval with ΣΔ>0, not 3/3.
  if (!epoch || !Number.isFinite(points) || !Number.isFinite(intervals)) {
    return '积累中：纪元刚开始，还没有可用区间；有 1 个有效区间且占用大于 0 就能出数。';
  }
  const missing = [];
  if (intervals < 1) missing.push('还没有有效区间');
  if (!(points > 0)) missing.push('占用还不是正数');
  if (!missing.length) return '积累中：纪元内的样本够门槛，下一轮重算就会出数。';
  return `积累中：${missing.join('，')}；1 个有效区间且占用大于 0 就出数，现在给不出数字，也不拿旧数据顶。`;
}

/**
 * v0.5.9 / D-59 #6: the ONE sentence a card with no number prints on its first
 * screen (layer 1). Everything about *how* a number would be made — the gate,
 * the source, the interval count — moved to layer 3; this is the conclusion
 * only. Kept as a pure function so the page and the guard see the same words.
 *
 * The value slot still says 「积累中」 or 「没有数字」 and the honesty badge
 * still says 「不可估」/「积累中」; this sentence is what sits under them.
 */
export function noNumberConclusion(monthly = {}) {
  if (monthly.status === 'accumulating') return '还在积累，暂时给不出数字';
  const reasons = Array.isArray(monthly.reasons) ? monthly.reasons : [];
  if (reasons.includes('amount_window')) return '按量额度，不适用';
  if (reasons.includes('snapshot_incomplete')
      || reasons.some((r) => String(r).startsWith('pagination_'))) {
    return '快照未对账，暂时没有数字';
  }
  if (reasons.includes('no_quota_card') || reasons.includes('account_without_quota_card')
      || reasons.includes('no_interval_source')) {
    return '没有额度窗口';
  }
  return '暂时没有数字';
}

/**
 * `169.7M` headline plus its band, as text (the card draws the markup).
 *
 * Both ends go through the same ladder as the point value, so the band reads in
 * the same units the headline does. The order the reader sees is the order of
 * the numbers: rounding is monotone inside a rung and a rung only starts at
 * `1.00`, so a rounded-down `low` and a rounded-up `high` can meet at the same
 * label but never cross (v0.3.1; `tests/units.test.js` walks the boundaries).
 */
export function bandText(monthly = {}) {
  const low = monthly.quota_month_low;
  const high = monthly.quota_month_high;
  if (low === null || low === undefined || high === null || high === undefined) return null;
  return `${humanTokens(low)} – ${humanTokens(high)}`;
}

/**
 * A token count as the integer it is, with thousands separators: `5,440,666,036`.
 *
 * Layers 1 and 2 abbreviate (`5.44B`) because a card has to be read at a glance;
 * layer 3 keeps the exact integer so the abbreviation never becomes the only
 * copy of the number. The rounding is `pyFixed(v, 0)` — Python's half-to-even on
 * the exact double — not `Math.round`, so the last digit is the report's digit.
 */
export function groupedInt(v) {
  if (v === null || v === undefined) return null;
  const text = pyFixed(v, 0);
  const neg = text.startsWith('-');
  const body = neg ? text.slice(1) : text;
  if (body === '0') return '0';
  return `${neg ? '-' : ''}${body.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

/** `2026-12-06 04:40:07Z` → `16:04`, in the zone the caller names. */
export function clockText(iso, tzOffsetMinutes) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const off = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : -new Date().getTimezoneOffset();
  const d = new Date(t + off * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** The same instant, written out: `2026-12-06 12:40（本地，UTC+08:00）`. */
export function stampText(iso, tzOffsetMinutes) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const off = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : -new Date().getTimezoneOffset();
  const d = new Date(t + off * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  const zone = `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}（本地时间 ${zone}）`;
}

/** `x 分钟前` for a stamp, or null when the clock is not usable. */
export function minutesAgo(iso, nowMs = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const minutes = Math.max(0, Math.round((nowMs - t) / 60_000));
  return minutes;
}

/** Token counts in a table cell: `—` is allowed there, zero is not implied. */
export function tokensText(v) {
  return v === null || v === undefined ? '—' : humanTokens(v);
}

/** Percent from a 0..1 fraction, for the tables. */
export function fractionText(v, n = 1) {
  return v === null || v === undefined ? '—' : pyPercent(v, n);
}

/** A plain decimal, for ratios and epsilon columns. */
export function numberText(v, n = 0) {
  return v === null || v === undefined ? '—' : pyFixed(v, n);
}
