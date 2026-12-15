// The page's drawing, as pure functions of a report — no DOM, no fetch.
//
// The panel answers one question first: *how many tokens does this account get
// this month, and can I trust that number?* So it is built in four layers and
// only the first one is open:
//
//   layer 0  one line: when the data is from, how many accounts, how many have
//            a number. Everything a disclaimer used to say lives behind ⓘ.
//   layer 1  one row per account: who, the monthly number and its band, a
//            trust badge, and one sentence. Cards open and close; all closed.
//   layer 2  after a card is opened: four kinds of "why", each one sentence,
//            no reason codes — `humanize.js` turns those into words.
//   layer 3  inside the same card, behind 「统计明细」: the per-segment table
//            and the account×model table. Nothing technical is printed.
//
// Nothing is deleted from the REPORT: every technical field and code still
// lives in the JSON (for troubleshooting). Only the PAGE stops printing them
// (A-19). Nothing is invented on the way up: an account with no number says
// 「不可估」and why, never 0 and never an array of dashes.
//
// Keeping the drawing out of the page means the same markup can be rendered in
// a test (or baked into a static preview) from a real report.

import { humanTokens, pyFixed, pyG, pyPercent, pyRound } from './time.js';
import { DEFAULT_CONFIG, RUNTIME_DEFAULTS } from './config.js';
import {
  TRUST, accumulationSentence, accumulationWhy, bandText, basisMixText, billingOf,
  cacheReadSentence, clockText,
  groupedInt,
  headlineSentence, isAccumulating, liveFailurePhrase, minutesAgo, monthMultiplierText,
  noNumberConclusion,
  previousInstanceOf, previousInstanceText,
  reasonPhrase, reliabilityPhrases, resetDayText, sensitivityRows, sensitivityText,
  spanDaysLabel,
  stampText,
  trustOf, unestimableWhy, whyLines, windowZh,
} from './humanize.js';

const CAVEAT_LEVEL_ZH = {
  do_not_compare: '不可用于比较',
  upper_bound_unusable: '上界不可用',
  reference_only: '只作参考',
};

// Layer 3 may name a code; it still says what the code means.
const REASONS_ZH = {
  sum_delta_low: '区间总跌幅不足（ΣΔ 低于 5%）',
  too_few_intervals: '可用区间数量不够',
  no_dominant_interval: '没有单模型主导的区间（混合区间不出模型数字）',
  boundary_wide: '边界误差带过宽，只能给上界',
  snapshot_incomplete: '快照未对账，拒绝给出任何数字',
  // v0.5.3 / B-1: counted in the reconciliation, kept out of the estimate
  epoch_rows_excluded: '有行早于数据纪元：算进对账，不参与估算',
  window_failed: '窗口读取失败',
  reading_unknown: '窗口没有读数（既无百分比也无额度）',
  amount_window: '这是额度量窗口（credits），不折算 token',
  sliding_window: '滑动窗口：重置时间跟着时钟走，没有窗口实例，不能当整月额度（D-13）',
  five_hour_window_excluded: '该账号最长的已声明窗口是 5 小时速率窗口，不折算成月额度（D-13）',
  rate_unstable: '区间前后半段速率不一致，期内口径变了，只作参考（D-14）',
  // N-2 (v0.7.3): more than one main credits window on one pin — the
  // ambiguous default (`aside` NULL == main) would otherwise price twice, silent.
  credit_main_window_ambiguous: '同一订阅出现多个主积分窗口，可能被重复定价；请核对网关的 aside 字段',
  window_failed_no_source: '窗口读取失败，也没有区间来源',
  instance_inconsistent: '窗口起点与重置不属于同一实例',
  not_read_since_reset: '读数早于本次重置',
  history_gap: '历史序列未覆盖窗口起点',
  start_stale: '窗口起点早于窗口最大长度',
  coverage_short: '日志未覆盖窗口起点',
  coverage_short_end: '日志末尾没有接到读数时刻，T 是短计数',
  f_below_floor: '已用比例低于 5% 门禁，整数百分比误差会被放大',
  f_zero: '窗口没有消耗，T/f 无定义',
  too_few_calls: '窗口内成功调用少于 20 次',
  not_estimable: '不可估（实现未给出原因，属于缺陷）',
  no_quota_card: '没有该账号的额度卡',
  no_interval_source: '没有可用的区间源窗口',
  // D-57 (v0.5.7): the v2 live-only small-interval path's own refusal reasons
  no_month_window: '没有可折算月额度的窗口（5 小时/滑动/按金额记都不算）',
  no_live_interval_source: '没有直读（source=live）的窗口读数，不能用缓存或历史凑区间',
  no_positive_tokens: '区间里有跌幅但没有正的 token 消耗，算不出估算',
  sum_delta_non_positive: '区间总跌幅不是正数（Δ=0 无法反推额度）',
  // D-46: the sustained-live switch suppressed a burst window (both were on)
  sustained_live: '持续直读供应商时不再开 burst 窗口（D-46 #6：持续直读优先）',
  primary_window_unusable: '最长声明窗口不可估；按 D-11 不回落短窗口',
  short_window_insufficient: '短窗口样本不足，×倍数会把误差同样放大',
  normalisation_assumed: '按窗口倍数换算成月额度（换算口径，不是供应商声明的月额度）',
  instance_dispersion: '历史窗口实例之间有离散度，误差带已放宽',
  model_exceeds_account: '模型纯区间数超过账号额度，已撤回（只保留份额）',
  model_four_way_conflict: '模型几种彼此不同的口径互相冲突（D-22）',
  consistency_conflict: '区间法与整窗 T/f 相差超过阈值，只作诊断不是证明（D-21）',
  cap_changed: '读数逆着消耗方向动了：限额被上调/下调，这段的 token 未计入（D-20）',
  cap_step_cleared: '大步跌幅经 token 复核是真实消耗，保留计入（D-20）',
  pagination_unverified: '分页覆盖不足，快照降级但仍可用于参考',
  pagination_incomplete: '分页计数未对账',
  no_samples_in_basis_window: '该窗口内没有这个模型的样本',
  interval_insufficient: '区间样本不足',
  // D-32 #2 / P2-1: the three buckets a sensitivity span can be emptied by
  no_valid_anchors: '这一档没有任何锚点（既没跨重置，也没有样本不足的计数）',
  insufficient_samples: '这一档每个锚点的样本都不够（区间数或占用幅度不够）',
  crosses_reset: '这一档会跨窗口重置，作废（不折算、不进中位数）',
  crosses_reset_and_insufficient: '这一档既跨窗口重置、样本也不够，作废',
  // D-35 #2 / C-6: `model_batch_mix_differs` was published as a bare English
  // code (7 times on the real report, all of them inside the raw JSON dump).
  // A code with a meaning and no Chinese is a code the reader cannot read.
  model_batch_mix_differs: '区间批次的模型占比与整窗占比相差超过 0.5%，'
    + '这个模型的份额只作参考（不撤回，ADR §4.11）',
  // diagnostics the estimator and the snapshot builder can carry
  account_without_quota_card: '这个账号没有任何额度卡（信息性，不影响其它账号）',
  cap_step_cleared: '一次大跌幅经 token 复核是真实消耗，保留计入（D-20）',
  cap_step_checked: '一次大跌幅经两段规则复核后仍按真实消耗计入，没记成限额变化（D-20）',
  history_unjoined: '这条历史序列没能和账号对上（改名或已过期），已忽略',
  history_unjoined_total: '有历史序列没能和账号对上（改名或已过期），总数见计数',
  interval_edges_dropped: '有区间边落在日志之外或没有 token，未计入区间法',
  log_starts_after_request: '日志起点晚于本次请求区间，头部覆盖是短计数',
  period_bounds_rejected: 'period 与请求区间对不上，按区间过滤并留下诊断（T1）',
  quota_duplicate_card: '同一账号读到多张额度卡，用的是最新那张',
  // v0.5.2 / A-11 / D-49: the epoch gate and its one diagnostic
  epoch_accumulating: '纪元刚开始，还没攪够 3 个区间 / 3 个百分点',
  epoch_gate_withdrew_number: '纪元内的证据不够，已把数字撑回「积累中」（说明估算器与纪元门槛不一致）',
  epoch_certificate_pending: '拉取凭证还是纪元之前的，计数对不上；下一次拉取会按纪元窗口重新认证',
  epoch_ready_disagrees_with_status: '纪元门槛与账号状态说的是两件事（过了 3/3 却没有月额度，或相反）；'
    + '对外只用「有数字的账号数」（F-1）',
  epoch_filter_dropped_in_memory: '库查询与内存纪元过滤结果不一致（说明两层过滤分歧，实际用的是过滤后的集合）',
  row_dedupe: '跨页重复的流水行已按 k 去重',
  row_duplicate_k: '同一个 k 的重复行在聚合前已丢弃',
  row_dedupe_mismatch: '去重计数与快照记录的重复数不一致',
  rows_attributed_sole: '有流水既没 key id 也没匹配的账号名，'
    + '只因该提供商只有一个账号才归属（可审计的兜底）',
  rows_attributed_sole_tokens: '上一类「按单账号兜底」行里的成功 in+out token 数',
  rows_unattributed: '有流水既没 key id 也没匹配的账号名，未计入任何账号',
  window_conflict: '同一账号的声明窗口互相矛盾：两个数并排，不平均、不挑选',
  window_saturated: '窗口已读到 100% 用量，这个数只作参考（dryRuns 未实现）',
  method_sensitivity_wide: '换窗口长度的结论相差较大，这张卡因此只作参考（D-30）',
  // `gates` keys and `dropped` keys are codes too: these are the full notes
  // the code list prints. A test asserts every gate and drop key that appears
  // in a report has a note here, so a new gate cannot be unexplained.
  sum_delta_ok: '占用幅度门槛：区间占用合计 ΣΔ 要够（默认 ≥ 5%）',
  interval_count_ok: '区间数量门槛：可用区间数要够（默认 ≥ 5）',
  share_ok: '单模型份额门槛：主导模型占比要够（默认 ≥ 95%）',
  boundary_ok: '边界精度门槛：边界误差带不能宽到没有意义',
  flat: '读数没跨过边界（Δ=0，无信息，但其 token 结转到下一次变化）',
  outside_log: '边落在日志覆盖范围之外',
  no_tokens: '区间内没有 token',
  no_reading: '这一点没有读数',
  no_instance: '不属于任何窗口实例',
  sliding: '滑动窗口的点，不参与区间',
  cap_rise: '读数向上跳：限额被上调过',
  cap_cut: '读数向下跳：限额被下调或跨了重置',
  // v0.8.4 (SPEC cccac34): the v2 small-interval estimator's own `dropped`
  // counters (report.v2.accounts[].dropped). `no_tokens`/`no_reading` above
  // already cover two of them; these are the rest. A-17's gap guard is the
  // only P1 change this release and the reason a card can go blank, so its
  // note must be readable when we print the count in the layer-3 fold.
  sampling_gap: '采样中断，这段数据不配对故丢弃（相邻直读间隔超过 3×采样间隔）',
  mixed_model: '区间里出现多个模型，整段丢弃（混合区间不出单模型数字）',
  zero_delta: '区间占用没有变化（Δ=0），无法反推额度',
  negative_delta: '占用回升（Δ<0），不是消耗，丢弃',
  crossed_reset: '区间跨了窗口重置，丢弃',
  // the rest of the diagnostic vocabulary this port can emit; a code that only
  // ever shows up in a fold still has to be readable when it does
  accounts_seen: '这次采集读到的账号数（信息性）',
  band_excludes_point: '误差带原本不含点估计，已按点估计放宽',
  gate_without_reason: '门槛没过但估算器没给出原因码（属于缺陷）',
  history_duplicate_entry: '同一账号有多条历史序列，用的是点数最多的那条',
  history_series_unjoined_native_label: '这条历史序列用的是采样器的默认名 <provider>/native，'
    + '对不上任何账号，因此不参与估计',
  history_series_unjoined_pin_unknown: '这条历史序列的 pin 在这个快照里没有账号，不参与估计',
  history_stale: '历史序列离读数时刻太久，实例判断因此保守',
  interval_source_policy_ignored: '区间源策略被配置改过但被忽略：有声明窗口时不能拿短窗口当头条（D-11）',
  magpie_holds_differs: 'magpie 自己的保留额度与我们的 io 口径相差过大（magpie 不计缓存，D-24）',
  pagination_counts_disagree: '分页计数与网关给的总数对不上',
  pages_overlapped: '相邻页有重叠的重复行（已去重）',
  percent_mismatch: '历史跌幅与额度卡上的占用百分比对不上，区间取两者之间',
  quota_card_multiple: '同一账号有多张额度卡，用的是最新那张',
  // sampler event reasons: not report codes, but they are English tokens in the
  // plugin's own event log, so they are named here as well
  bursts: '采样器事件：这一小时的 burst 预算用完了',
  live_interval: '采样器事件：两次真读供应商的间隔不足，本次回退到缓存',
};

/** Does this port have a curated Chinese note for that code? (C-6's test) */
export function hasReasonZh(code) {
  if (typeof code !== 'string' || !code) return false;
  if (code.startsWith('only_')) return true; // the `only_<window>` family
  return Object.prototype.hasOwnProperty.call(REASONS_ZH, code);
}

/**
 * Every code a JSON tree carries — `reason`, `reasons`, `code`, `flags`, plus
 * the keys of `gates` and `dropped`, which are codes too.
 *
 * The page uses this to publish *its own* code list per card: the raw JSON dump
 * at the bottom of layer 3 is unmodified by design, so the only way every code
 * it prints also has a Chinese note is for the note list to be built from the
 * same tree. C-6's test walks the same helper.
 */
export function collectCodes(value, out = new Set(), key = null) {
  const CODE_FIELDS = ['reason', 'reasons', 'code', 'codes', 'flags', 'reason_code'];
  const CODE_KEYS = ['gates', 'dropped'];
  if (Array.isArray(value)) {
    for (const v of value) {
      if (typeof v === 'string' && CODE_FIELDS.includes(key)) out.add(v);
      else collectCodes(v, out, key);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (CODE_KEYS.includes(k) && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const kk of Object.keys(v)) out.add(kk);
        continue;
      }
      if (CODE_FIELDS.includes(k)) {
        if (typeof v === 'string') out.add(v);
        else if (Array.isArray(v)) {
          for (const x of v) if (typeof x === 'string') out.add(x);
        }
        continue;
      }
      collectCodes(v, out, k);
    }
  }
  return out;
}

/**
 * A code with its Chinese note — layer 3 only.
 *
 * C-6 / CONTRACT invariant 7: no bare English code on the page, in any layer.
 * A code this port has no note for is not dropped (it is evidence) and not left
 * in English either: it says it has no note yet, which is a defect a reader can
 * report by name instead of seeing `some_new_code` and moving on.
 */
export function reasonZh(code) {
  if (!code) return '';
  const zh = REASONS_ZH[code];
  if (zh) return `${code} — ${zh}`;
  if (String(code).startsWith('only_')) return `${code} — 只有该窗口能估`;
  return `${code} — 这个码还没有中文说明（属于缺陷，记在 src/render.js 的 REASONS_ZH）`;
}

/** Window states, in Chinese, with the code kept beside it in layer 3. */
;

;

;

;

/**
 * `band_source.used` in the panel's words (layer 3).
 *
 * The report keeps the field as an object (`{boundary, instances, used}`) —
 * the shape is part of schema /4 and is not renamed here.
 *
 * P3-3 (D-36 #4): the words now match ADR-0002's own terms. The published band
 * is the **statistical band** (发布带 = 实例分位带 ∪ 边界带, ADR §D-30 #1, §D-8)
 * and never the sensitivity union; and `used: 'none'` does not mean "only the
 * boundary precision" — it means **no band at all**, because a null
 * `quota_month` has nothing to be uncertain about (D-8/ADR §3). v0.4.3 labelled
 * that case with a band that does not exist, which is the one thing a
 * "how sure are we" line must not do.
 */
;

;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const isNil = (v) => v === null || v === undefined;

/** A token count. `—` is allowed in a table cell; a zero never stands for one. */
function tok(v) {
  return isNil(v) ? '<span class="unknown">—</span>' : esc(humanTokens(v));
}

function pctStr(v, n = 1) {
  return isNil(v) ? '<span class="unknown">—</span>' : esc(pyPercent(v, n));
}

function band(low, high) {
  if (isNil(low) || isNil(high)) return '<span class="unknown">—</span>';
  return `[${esc(humanTokens(low))} … ${esc(humanTokens(high))}]`;
}

function badge(trust) {
  // A-21: complete DaisyUI class literals — never a badge- plus variable. The Tailwind
  // JIT scanner only sees whole strings; a concatenated class is purged from
  // the built CSS with no build error and no test error.
  if (trust === 'trusted') return `<span class="badge badge-success ok">${esc(TRUST[trust])}</span>`;
  if (trust === 'reference') return `<span class="badge badge-warning warn">${esc(TRUST[trust])}</span>`;
  return `<span class="badge badge-ghost muted">${esc(TRUST[trust])}</span>`;
}

// ---------------------------------------------------------------------------
// A-22 / D-67 (v1.1.0): the visual system of the redesigned panel.
//
// Every class literal below is COMPLETE (A-21⑨ / D-66): a conditional value is
// chosen between whole strings and never assembled as `foo-${bar}`, because the
// Tailwind JIT only sees the strings that appear in this file. Whole-element
// branches keep the same rule: a helper that switches colour returns the
// finished element, so no class attribute in this renderer contains an
// interpolation.
// ---------------------------------------------------------------------------

/** A tiny clock age: 刚刚 / N 分钟前 / N 小时前 / N 天前. */
function agoText(iso, nowMs) {
  const minutes = minutesAgo(iso, nowMs);
  if (minutes === null) return null;
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} 小时前`;
  return `${Math.round(minutes / 1440)} 天前`;
}

/** The provider segment's first letter, for the identity block. */
function initialsOf(pin) {
  const provider = String(pin || '').split('/')[0].trim();
  const ch = provider.charAt(0);
  return ch ? ch.toUpperCase() : '?';
}

/**
 * A-24 / D-69 (v1.3.0): the alias beside a real name — `provider · acc-N`,
 * built from the pin's own two segments. When the card title already shows
 * the pin (no display name), the caller does not add this line at all, so the
 * alias never appears twice.
 */
function aliasLine(pin) {
  const parts = String(pin || '').split('/');
  return parts.length > 1 ? `${parts[0]} · ${parts.slice(1).join('/')}` : String(pin || '');
}

/** One KPI cell: a real `stat` with a short value and a secondary line. */
function statCell(kind, title, value, desc) {
  const valueHtml = kind === 'through-stale'
    ? `<div class="stat-value text-2xl tabular-nums text-error">${esc(value)}</div>`
    : `<div class="stat-value text-2xl tabular-nums">${esc(value)}</div>`;
  return `<div class="stat" data-kpi="${esc(kind)}">
        <div class="stat-title text-xs">${esc(title)}</div>
        ${valueHtml}
        <div class="stat-desc text-xs">${esc(desc)}</div>
      </div>`;
}

/**
 * A-22 ④: the 「订阅额度 · 30 天窗口 · model-name」 line. Each segment is one
 * unbreakable token, so a 390px screen wraps BETWEEN segments and never splits
 * a model name at its hyphens (`deepseek-v4.1-flash` used to break after the
 * last dash). The separator stays breakable.
 */
function kindLine(text) {
  const parts = String(text || '').split(' · ').filter(Boolean);
  if (!parts.length) return '';
  return `<span class="acct-kind sub">${parts
    .map((p) => `<span class="whitespace-nowrap">${esc(p)}</span>`).join(' · ')}</span>`;
}

/**
 * The usage bar (A-22 ②). `null`/`NaN` renders NOTHING — an unknown usage is not
 * 0% and must not be drawn as an empty bar. A real 0 does render, as a 0% bar.
 * The colour is a complete literal per branch (<80 主色 · 80–94 警告 · ≥95 错误).
 */
function progressHtml(usedPct, resetText) {
  if (isNil(usedPct)) return '';
  const raw = Number(usedPct);
  if (!Number.isFinite(raw)) return '';
  const v = Math.max(0, Math.min(100, raw));
  const shown = pyFixed(pyRound(v, 1), 1);
  const attrs = `value="${shown}" max="100" aria-valuenow="${shown}"`;
  let bar;
  if (v >= 95) {
    bar = `<progress class="progress progress-error mt-1 w-full" ${attrs}></progress>`;
  } else if (v >= 80) {
    bar = `<progress class="progress progress-warning mt-1 w-full" ${attrs}></progress>`;
  } else {
    bar = `<progress class="progress progress-primary mt-1 w-full" ${attrs}></progress>`;
  }
  const reset = resetText
    ? `<span class="sub">· 重置于 ${esc(resetText)}</span>` : '';
  return `<div class="mt-3 usage-bar">
      <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <span class="sub">本窗口已用</span>
        <span class="text-xs tabular-nums"><span class="font-semibold">${shown}%</span> ${reset}</span>
      </div>
      ${bar}
    </div>`;
}

/**
 * The badge a card carries, which is not always one of the three trust states
 * (v0.5.5, D-52 #1 / BACKLOG B-14).
 *
 * An account inside a young epoch has no number *yet* — that is "waiting", not
 * "unestimable". The grey 「不可估」 badge said the second thing about the first
 * case, next to a headline that said 积累中: two answers to one question. The
 * word here is the card's own word, and `awaiting` styles it as in progress
 * rather than as a verdict. `TRUST` keeps its three states — this is not a
 * fourth trust level, it is the absence of a number with a reason.
 */
function badgeFor(monthly, trust, accumulating) {
  // A-24 / D-69 (v1.3.0): the identity row is nowrap, so the badge must not be
  // squeezed by a long display name — same shrink-0 rule as the credit and
  // read-failed cards (A-23 ⑪).
  if (accumulating) return '<span class="badge badge-ghost awaiting shrink-0 whitespace-nowrap">积累中</span>';
  if (trust === 'trusted') {
    return `<span class="badge badge-success ok shrink-0 whitespace-nowrap">${esc(TRUST[trust])}</span>`;
  }
  if (trust === 'reference') {
    return `<span class="badge badge-warning warn shrink-0 whitespace-nowrap">${esc(TRUST[trust])}</span>`;
  }
  return `<span class="badge badge-ghost muted shrink-0 whitespace-nowrap">${esc(TRUST[trust])}</span>`;
}

/**
 * A-22 ④ (v1.1.0): a STRUCTURAL no-number account (按量额度 / 没有额度卡 /
 * 没有区间来源) is a compact row, not a card. One line: who, what kind, the
 * honesty badge, and one short reason. No fake chevron, no fold, no empty
 * table — there is nothing behind it to open.
 */
function compactRow(monthly, account, windows) {
  const pin = monthly && monthly.pin;
  const trust = trustOf(monthly);
  const type = billingOf(account, windows);
  const reason = noNumberConclusion(monthly);
  // A-24 / D-69 (v1.3.0): the compact row keeps the pin as its stable key, and
  // a conversational account's real name now precedes it — the row stays
  // findable by both what the reader knows (the name) and what the report says
  // (the alias).
  const name = typeof account.display_name === 'string' && account.display_name
    ? `${account.display_name} · ` : '';
  // A-22 ④: one row says the reason ONCE. `按量额度（credits）` as the type and
  // `按量额度，不适用` as the reason are the same sentence twice, so compare the
  // idea (text before the bracket / the first clause), not the raw strings.
  const core = (t) => String(t || '').replace(/（[^）]*）/g, '').replace(/[，,].*$/, '').trim();
  const id = `nodata-${String(pin).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  return `<li class="no-number-row flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3" id="${esc(id)}" data-trust="${esc(trust)}">
        <span class="acct-name text-sm font-semibold">${esc(name)}${esc(pin)}</span>
        ${type ? `<span class="acct-kind sub">${esc(type)}</span>` : ''}
        ${badge(trust)}
        ${reason && reason !== type && core(reason) !== core(type) ? `<span class="sub">${esc(reason)}</span>` : ''}
      </li>`;
}

/**
 * A-19 ⑪ (v0.9.2): the ⓘ 「关于这份数据」 fold is FOUR plain sentences —
 * not a second technical audit. This fold is NOT inside data-layer="3": it
 * sits in the page header (first screen), so it must be as clean as layer 1.
 * Every removed row (完整性 / completeness_evidence / offset / 账本行数 /
 * 归属账号 / 去重 / 窗口 N 个（可估 N）/ 覆盖区间 / ISO 原始时间戳 /
 * magpie 版本 / 数据年龄 / 更新方式 / 记录起点) stays in the REPORT JSON for
 * troubleshooting; only the PAGE stops printing it.
 *
 * Cadence comes from the live report when the sampler is in sustained mode,
 * otherwise from the configured reading rhythm — never a hardcoded constant.
 */
function cadenceSeconds(meta, options = {}) {
  const runtime = meta.runtime || {};
  const st = runtime.sampling;
  if (st) {
    const live = st.interval_seconds || st.sustained_interval_seconds;
    if ((st.sustained_live || st.live_mode === 'sustained') && live) {
      const n = Math.round(Number(live));
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  if (options.intervalSeconds) {
    const n = Math.round(Number(options.intervalSeconds));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return RUNTIME_DEFAULTS.usage.interval_seconds;
}

function infoHtml(meta, counts, options = {}) {
  const tz = options.tzOffsetMinutes;
  // ① 数据更新到（本地时间）— A-19 ⑪ / v0.9.3: the newest DATA row's time,
  // NOT the report's build time. When collection stalls, meta.collected_at keeps
  // advancing while data_through freezes; using it here made ⓘ say 「更新到
  // 12:00」 beside a banner that said 「数据截至 11:36（24 分钟前）」. Fall back
  // to collected_at only when a report has no freshness block at all (e.g. the
  // golden baseline), so the sentence never goes blank.
  const runtimeFresh = (meta.runtime && meta.runtime.data_freshness)
    || options.freshness || null;
  const through = runtimeFresh && runtimeFresh.data_through
    ? runtimeFresh.data_through : meta.collected_at;
  const updated = esc(stampText(through, tz) || '—');
  // ② 从什么时候开始记录 — the epoch start, as a plain local date.
  const epoch = options.epoch || {};
  // stampText ends with （本地时间 UTC+08:00）; keep date + clock, drop the
  // zone suffix so the sentence reads 「从 2026-12-09 11:56 开始记录」.
  const startFull = epoch.start && (stampText(epoch.start, tz) || epoch.start);
  const start = startFull && String(startFull).replace(/（本地时间[^）]*）\s*$/, '');
  const since = start
    ? `从 ${esc(start)} 开始记录`
    : '从最早的记录开始统计';
  // ③ 多久读一次 — one number, in seconds.
  const secs = cadenceSeconds(meta, options);
  // ④ 这是估算，不是精确额度.
  return `<div class="info-body"><dl class="facts">`
    + `<div><dt>数据更新到</dt><dd>${updated}</dd></div>`
    + `<div><dt>从什么时候开始记录</dt><dd>${since}</dd></div>`
    + `<div><dt>多久读一次</dt><dd>每 ${esc(secs)} 秒读一次</dd></div>`
    + `<div><dt>这是估算</dt><dd>这是估算值，不是精确额度</dd></div>`
    + `</dl></div>`;
}

/**
 * Layer 1 + 2 + 3 for one account.
 *
 * `options`: `{ tzOffsetMinutes }`. The card is a `<details>` element, so it
 * opens without a line of JavaScript and starts closed.
 */
/**
 * D-57 (v0.5.7) number source; D-59 / A-14 (v0.5.8) display rewrite. One clean
 * 30-min live interval must still publish a number, so the card is filled from
 * `report.v2` whenever the v1 headline has none (v1 stays untouched, D-33).
 *
 * D-59: the user wants the conclusion, not "how the number was made". Layers
 * 1/2 carry ONLY the account, its models, the number and the honesty badge
 * 「样本少、仅参考」. Everything mechanical — the formula, source counts,
 * interval count, ΣΔ, the account×model table, the sample note — moves to the
 * layer-3 fold. No code and no naked ΣT/ΣΔ reaches an open card.
 */
/**
 * A-19 / D-64 (v0.9.0): the v2 estimator's `dropped` counters, in ONE line of
 * plain Chinese — no reason codes, no per-code list. N is the sum of all the
 * dropped counters (incomplete segments that did not enter the estimate).
 * The codes still ride in report JSON for troubleshooting; only the UI stops
 * enumerating them. N=0 -> no line at all. Layer 3 only (A-14).
 */
// A-19 ⑭ (v0.9.3): N counts ONLY genuine data loss — outside_log / no_tokens /
// no_reading. flat (Δ=0 carry), no_instance / sliding (structural), cap_rise /
// cap_cut (a complete reading at a changed cap) and the v2 guard codes
// (zero_delta / negative_delta / crossed_reset / mixed_model / sampling_gap)
// each have their own meaning and are NOT 「数据不完整」.
const DROPPED_LOSS_KEYS = ['outside_log', 'no_tokens', 'no_reading'];
function droppedLossCount(dropped) {
  const d = dropped && typeof dropped === 'object' ? dropped : {};
  let n = 0;
  for (const k of DROPPED_LOSS_KEYS) {
    const v = Number(d[k]);
    if (Number.isFinite(v) && v > 0) n += Math.trunc(v);
  }
  return n;
}
function droppedHtmlFrom(dropped, cls = '') {
  const n = droppedLossCount(dropped);
  if (!(n > 0)) return '';
  return `<p class="sub${cls ? ` ${cls}` : ''}">另有 ${esc(n)} 段数据不完整，未计入</p>`;
}
// A-26 ⑥ (v1.4.2): in the v2 fold this line sits AFTER the detail table, so it
// needs its own 16px. The v1 copy sits directly under the summary, whose mb-4
// already supplies the gap — and because `.collapse` is a grid container the
// margins do NOT collapse there, so a shared mt-4 would make v1 32px.
function v2DroppedHtml(dropped) {
  return droppedHtmlFrom(dropped, 'mt-4');
}

/**
 * A-19 / D-64 (v0.9.0): a UTC microsecond stamp -> local `MM-DD HH:MM`.
 * The estimator emits `t0`/`t1` as ISO strings (fmtTs); parse them and shift
 * by the caller's tz offset. Never fall back to the host zone silently — an
 * unusable stamp reads `??-?? ??:??` rather than a lie.
 */
function detailMinute(iso, tzOffsetMinutes) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '??-?? ??:??';
  const off = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : -new Date().getTimezoneOffset();
  const d = new Date(t + off * 60_000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/**
 * A-19 / D-64 (v0.9.0): a seconds span -> the short 时长 phrase. Local helper
 * (the old `humanDuration` was only used by the now-deleted v2 mechanism text).
 */
function detailDuration(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s)) return '未知';
  if (s < 60) return `${Math.round(s)} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟`;
  if (s < 86400) return `${(s / 3600).toFixed(1)} 小时`;
  return `${(s / 86400).toFixed(1)} 天`;
}

/**
 * A-19 / D-64 (v0.9.0): the 统计明细 table. Every cell comes straight from
 * `acc.intervals_detail` (precomputed by the estimator); the renderer does NO
 * secondary calculation. Only the most recent 20 segments render when there
 * are more, with a 「共 N 段，显示最近 20 段」 note.
 */
const DETAIL_MAX_ROWS = 20;
/**
 * v0.9.4 (A-19 ⑬ follow-up): a plain-language hint beside the 推算额度 that
 * states the window → month relation, so a reader who divides Token合计 by
 * 额度变化合计 by hand does not come out N-times too small. The factor comes
 * straight from the report (`multiplier`); it is NEVER hardcoded. No banned
 * jargon: the word uses 「×」 and the window name, not a formula term.
 */
function multiplierNote(mult, window) {
  if (isNil(mult)) return '';
  const m = Number(mult);
  if (!Number.isFinite(m) || m <= 0) return '';
  const shown = Number.isInteger(m) ? String(m) : String(pyRound(m, 4));
  const win = window ? `${windowZh(window)}额度` : '窗口额度';
  return `（= ${win} × ${shown}）`;
}

/**
 * A-19 / v0.9.1: the 统计明细 table, shared by the v1 and v2 cards. Every cell
 * comes straight from a report-side `intervals_detail` array (precomputed by
 * the estimator — the renderer does NO secondary calculation). Optional totals
 * (`detailTotal`) are passed from the report's own aggregate fields; when they
 * are absent the 合计 row prints only what the detail rows actually carry.
 */
/**
 * A-22 ⑤ (v1.1.0): the layer-3 summary grid — four cells, every value read
 * from the report's own aggregate fields, never re-derived from the visible
 * rows. It replaces the old squeezed second `<table>` (A-19 合计行).
 * No aggregate at all (an accumulating card) -> no grid, so the empty state
 * still has no 合计 word in it (A-19 ⑫).
 */
function summaryGrid({ segments, deltaPct, tokens, quota, mult, window }) {
  const seg = Number(segments);
  const hasSeg = Number.isFinite(seg) && seg > 0;
  const hasAny = hasSeg || !isNil(deltaPct) || !isNil(tokens) || !isNil(quota);
  if (!hasAny) return '';
  const cell = (label, value, note = '') => `<div class="rounded-xl bg-base-200 p-3">
        <div class="sub">${esc(label)}</div>
        <div class="mt-1 text-sm font-semibold tabular-nums">${esc(value)}</div>
        ${note ? `<div class="sub mt-1">${esc(note)}</div>` : ''}
      </div>`;
  const cells = [
    // 区间段数 (not 有效区间): the guard scans for that older mechanism word in
    // every layer; this label is a plain count a reader can act on.
    cell('区间段数', hasSeg ? `${Math.trunc(seg)} 段` : '—',
      hasSeg && seg > DETAIL_MAX_ROWS ? `显示最近 ${DETAIL_MAX_ROWS} 段` : ''),
    cell('额度变化合计', isNil(deltaPct) ? '—' : `${deltaPct} 个百分点`),
    cell('Token 合计', isNil(tokens) ? '—' : groupedInt(tokens)),
    cell('推算月额度', isNil(quota) ? '—' : groupedInt(quota),
      isNil(quota) ? '' : multiplierNote(mult, window)),
  ];
  return `<div class="summary-grid mt-4 grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-4">${cells.join('')}</div>`;
}

/**
 * A-19 / v0.9.1: the 统计明细 table, shared by the v1 and v2 cards. Every cell
 * comes straight from a report-side `intervals_detail` array (precomputed by
 * the estimator — the renderer does NO secondary calculation). Optional totals
 * (`detailTotal`) are passed from the report's own aggregate fields.
 *
 * A-22 ⑤ (v1.1.0): the totals are a 4-cell grid above the table, not a second
 * table; the table sits in an `overflow-x-auto` box with a 620px floor so a
 * narrow screen scrolls the table itself instead of breaking the clock text.
 */
function detailTable(detailIn, tzOffsetMinutes, detailTotal = {}, emptyText = '还没有明细，攒够就能出数') {
  const detail = Array.isArray(detailIn) ? detailIn : [];
  const total = detail.length;
  const shown = total > DETAIL_MAX_ROWS ? detail.slice(-DETAIL_MAX_ROWS) : detail;
  const grid = summaryGrid({
    segments: isNil(detailTotal.segments) ? total : detailTotal.segments,
    deltaPct: detailTotal.delta_pct,
    tokens: detailTotal.tokens,
    quota: detailTotal.quota,
    mult: detailTotal.multiplier,
    window: detailTotal.window,
  });
  // A-19 ⑫ (v0.9.2): with no intervals, render NO table header and NO
  // 「共 0 段」 row — just the grid (if the report still has an aggregate) and
  // one plain sentence. The caller adds the accumulation notice.
  if (!total) return `${grid}${emptyText ? `<p class="sub mt-4">${esc(emptyText)}</p>` : ''}`;
  const rows = shown.map((iv) => `<tr>`
    + `<td class="whitespace-nowrap py-3">${esc(detailMinute(iv.t0, tzOffsetMinutes))} → ${esc(detailMinute(iv.t1, tzOffsetMinutes))}</td>`
    + `<td class="whitespace-nowrap text-right tabular-nums py-3">${esc(detailDuration(iv.span_seconds))}</td>`
    + `<td class="whitespace-nowrap text-right tabular-nums py-3">${esc(iv.old_pct)}% → ${esc(iv.new_pct)}%</td>`
    + `<td class="whitespace-nowrap py-3">${esc(iv.model)}</td>`
    + `<td class="text-right tabular-nums py-3">${esc(groupedInt(iv.tokens))}</td>`
    + '</tr>').join('');
  const table = `<div class="mt-4 w-full max-w-full min-w-0 overflow-x-auto rounded-xl border border-base-300">
      <table class="table table-sm table-zebra detail-table min-w-[620px]">
        <thead class="bg-base-200 text-xs"><tr>`
    + '<th class="py-3">时间</th><th class="py-3 text-right">时长</th><th class="py-3 text-right">额度变化</th>'
    + '<th class="py-3">模型</th><th class="py-3 text-right">Token 消耗</th>'
    + `</tr></thead><tbody>${rows}</tbody></table></div>`;
  return `${grid}${table}`;
}

/** v2 card's accumulator: detail rows + aggregate numbers from the v2 report. */
function v2DetailHtml(acc, tzOffsetMinutes) {
  return detailTable(acc.intervals_detail, tzOffsetMinutes, {
    delta_pct: Number(pyRound((Number(acc.sum_delta) || 0) * 100, 3)),
    tokens: Math.trunc(Number(acc.sum_tokens) || 0),
    quota: acc.quota_month,
    multiplier: acc.multiplier,
    window: acc.window,
  });
}

/**
 * A-19 / v0.9.1: the v1 card's 统计明细 — same table as v2, fed by the
 * additive `monthly.intervals_detail` the estimator precomputed. Totals come
 * from the report's own aggregate fields, never re-derived from visible rows.
 */
function v1DetailHtml(monthly, tzOffsetMinutes, emptyText) {
  const interval = monthly.interval || {};
  return detailTable(monthly.intervals_detail, tzOffsetMinutes, {
    delta_pct: isNil(interval.sum_delta) ? null
      : Number(pyRound(Number(interval.sum_delta) * 100, 3)),
    tokens: isNil(interval.sum_tokens) ? null : Math.trunc(Number(interval.sum_tokens)),
    quota: monthly.quota_month,
    multiplier: monthly.source_mult,
    window: monthly.basis_window,
  }, emptyText);
}

/** A clean 账号 × 模型 summary (numbers only; no mechanism, no codes). */
function v1ModelTable(models) {
  const priced = (Array.isArray(models) ? models : []).filter((m) => !isNil(m.monthly_share));
  if (!priced.length) return '';
  const rows = priced.map((m) => `<tr><td class="py-2.5">${esc(m.model)}</td>`
    + `<td class="py-2.5">${esc(groupedInt(Math.trunc(Number(m.monthly_share))))}</td>`
    + `<td class="py-2.5">${esc(pyFixed(pyRound(Number(m.share_pct) || 0, 1), 1))}%</td></tr>`).join('');
  return '<div class="mt-4 mb-2 text-sm font-semibold">账号 × 模型</div>'
    + '<table class="table table-sm mt-2"><thead><tr><th class="py-2.5">模型</th><th class="py-2.5">月额度</th><th class="py-2.5">份额</th></tr></thead>'
    + `<tbody>${rows}</tbody></table>`;
}

export function renderV2Card(acc, options = {}) {
  const pin = acc && acc.pin;
  const id = `v2-${String(pin).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  // A-24 / D-69 (v1.3.0): same header rule as every other card — the real
  // name leads, the alias joins the identity line.
  const display = typeof (options.account || {}).display_name === 'string'
    && options.account.display_name ? options.account.display_name : null;
  const headName = display || pin;
  const models = Array.isArray(acc.models) ? acc.models : [];
  const priced = models.filter((m) => !isNil(m.quota_month));
  // Layer 3 — the account×model table (the per-model numbers are evidence).
  // A-22 ⑤: the share column carries a mini bar (96px, clamped 0–100) beside
  // the exact percentage; the width never reaches past the cell.
  const rows = priced.length
    ? priced.map((m) => {
      const share = Math.max(0, Math.min(100, Number(m.share_pct) || 0));
      const shareShown = pyFixed(pyRound(share, 1), 1);
      return `<tr><td class="whitespace-nowrap py-2.5">${esc(m.model)}</td>`
        + `<td class="value text-right tabular-nums py-2.5">${esc(humanTokens(m.quota_month))}</td>`
        + `<td class="text-right tabular-nums py-2.5">${esc(m.intervals)}</td>`
        + '<td class="py-2.5"><div class="flex items-center gap-2">'
        + `<progress class="progress progress-primary h-1.5" style="width: clamp(0px, 96px, 100%)" value="${shareShown}" max="100" aria-valuenow="${shareShown}"></progress>`
        + `<span class="text-xs tabular-nums">${shareShown}%</span></div></td>`
        + `${m.withdrawn_for_exceeding_account ? '<td class="sub py-2.5">超过账号额度，已撤回</td>' : '<td class="py-2.5"></td>'}`
        + '</tr>';
    }).join('')
    : '';
  // The single conclusion badge is the honesty floor (A-13 ⑥) — it stays, and
  // A-22 ② moves it next to the identity instead of the far right of the card.
  const badge = acc.low_sample
    ? '<span class="badge badge-warning warn">样本少、仅参考</span>' : '';
  // Layer 1: account · model · number · badge. Show the DOMINANT model (the
  // one the number is really about) as the label next to the account quota.
  // A tiny priced leftover (e.g. a 0.001% model whose own quota survived while
  // the dominant one was withdrawn) must not stand in for the headline number.
  const labelled = models.length
    ? [...models].sort((a, b) => (Number(b.share_pct) || 0) - (Number(a.share_pct) || 0))[0]
    : null;
  const modelName = labelled && labelled.model ? esc(labelled.model) : '';
  const kindBits = [];
  if (display) kindBits.push(aliasLine(pin));
  if (acc.window) kindBits.push(`${windowZh(acc.window)}窗口`);
  if (modelName) kindBits.push(modelName);
  const kind = kindBits.join(' · ');
  // A-22 ②: the usage bar reads the estimator's own additive fields — the page
  // never derives them (`current_used_pct` / `resets_at`).
  const reset = acc.resets_at
    ? resetDayText(acc.resets_at, options.tzOffsetMinutes, options.nowMs) : null;
  const progress = progressHtml(acc.current_used_pct, reset);
  // Layer 2 — the same 2-column fact grid as the v1 card (A-22 ⑤).
  const whyFacts = [];
  if (acc.window) {
    whyFacts.push({ label: '窗口', text: monthMultiplierText(acc.window, acc.multiplier)
      || `用的是 ${windowZh(acc.window)}窗口` });
  }
  if (!isNil(acc.current_used_pct)) {
    whyFacts.push({ label: '用量',
      text: `本窗口占用了 ${pyPercent(Number(acc.current_used_pct) / 100, 1)}` });
  }
  whyFacts.push({ label: '可靠性', text: acc.low_sample
    ? '样本少，只作参考' : '期内用量平稳，可以当作参考值' });
  const whyHtml = `<div class="why mt-4 mb-4 grid gap-3 sm:grid-cols-2" data-layer="2">`
    + whyFacts.map((l) => `<div class="why-fact rounded-xl bg-base-200 p-3">`
      + `<div class="sub">${esc(l.label)}</div>`
      + `<div class="mt-1 text-sm">${esc(l.text)}</div></div>`).join('')
    + '</div>';
  // A-21 ⑨ (v1.0.1): a REAL DaisyUI card — card > card-body > card-title —
  // wrapped in a native checkbox `collapse` so the whole card still opens on
  // click with zero JS.
  return `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card" id="${id}">
    <input type="checkbox" class="acct-toggle" aria-label="展开账号明细" />
    <div class="collapse-title card-body py-4 pl-4 pr-10">
      <h2 class="card-title flex flex-wrap items-start justify-between gap-3">
        <span class="flex min-w-0 items-center gap-3">
          <span class="avatar-cell flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary text-sm font-bold text-primary-content" aria-hidden="true">${esc(initialsOf(pin))}</span>
          <span class="flex min-w-0 flex-col gap-1">
            <span class="flex flex-nowrap items-center gap-2">
              <span class="acct-name min-w-0 truncate font-semibold">${esc(headName)}</span>
              ${badge}
            </span>
            ${kind ? kindLine(kind) : ''}
          </span>
        </span>
        <span class="flex shrink-0 flex-col items-end text-right">
          <span class="sub">推算月额度</span>
          <span class="text-[32px] font-extrabold leading-none tabular-nums value">${esc(humanTokens(acc.quota_month))}</span>
        </span>
      </h2>
      ${progress}
    </div>
    <div class="collapse-content min-w-0 px-4 pb-4 max-sm:px-3">
    ${whyHtml}
    <details class="collapse collapse-arrow tech" data-layer="3">
      <summary class="mb-4 border-b border-base-300 py-2.5 text-sm font-semibold">统计明细</summary>
      ${v2DetailHtml(acc, options.tzOffsetMinutes)}
      ${v2DroppedHtml(acc.dropped)}
      <div class="mt-4 mb-2 text-sm font-semibold">账号 × 模型</div>
      <div class="mt-2 w-full max-w-full min-w-0 overflow-x-auto rounded-xl border border-base-300">
      <table class="table table-sm min-w-[620px]"><thead class="bg-base-200 text-xs"><tr><th class="py-2.5">模型</th><th class="py-2.5 text-right">月额度</th><th class="py-2.5 text-right">区间</th><th class="py-2.5">份额</th><th class="py-2.5">备注</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="sub">没有可用的单模型区间</td></tr>'}</tbody></table></div>
    </details>
    </div>
  </div>`;
}

/**
 * A-16 / D-61 (v0.7.0): credit-equivalent token rates, LAYER 3 ONLY.
 *
 * A standalone folded `<details class="tech">` next to the cards. Nothing in
 * its summary or above it mentions credits, so the first two layers (A-14)
 * stay conclusion-only: the text lives behind the fold and can be audited.
 * `tokens_per_credit`, `积分换算` and `token/积分` appear nowhere else.
 */
function creditEntryNotes(entries) {
  return entries.map((e) => {
    const head = `${esc(e.pin || '')} · ${esc(e.model || '')}`;
    if (e.status === 'no_main_window') {
      return `<div class="note mt-4">${esc(e.pin || '')}：${esc(e.note || '没有主额度窗口，不做积分换算')}</div>`;
    }
    if (e.status !== 'ok' || e.tokens_per_credit === null) {
      const n = Number(e.samples) || 0;
      const why = n < 3
        ? `积分样本不足（${n} 个，需 ≥3），暂不出数`
        : `积分样本波动过大（CV ${e.cv === null ? '不可算' : esc(e.cv)}，需 ≤0.3），暂不出数`;
      return `<div class="note mt-4">${head}：${why}</div>`;
    }
    const pct = e.cv === null ? '未知' : `${Math.round(Number(e.cv) * 100)}%`;
    return `<div class="note mt-4">积分换算：${head} ≈ ${esc(groupedInt(e.tokens_per_credit))} token/积分`
      + `（${esc(e.samples)} 样本，波动 ${pct}，区间 ${esc(groupedInt(e.min))}–${esc(groupedInt(e.max))}）`
      + `；口径：输入 + 输出 + 缓存读写（网关内全部 token）；月等效 ≈ ${esc(groupedInt(e.quota_month_tokens))} token`
      + `（月总额 ${esc(e.limit)} 积分 × 换算率）。${esc(e.note || '')}</div>`;
  }).join('');
}

export function renderCreditsSection(credits, options = {}) {
  const exclude = new Set((options && options.excludePins) || []);
  const all = (credits && Array.isArray(credits.entries)) ? credits.entries : [];
  const entries = all.filter((e) => e && !exclude.has(String(e.pin)));
  if (!entries.length) return '';
  const warns = (credits && Array.isArray(credits.diagnostics))
    ? credits.diagnostics.filter((d) => d && d.level === 'warn') : [];
  const warnLines = warns.map((d) => `<div class="note mt-4">⚠ ${esc(reasonZh(d.code))}`
    + `${d.pin ? ` · ${esc(d.pin)}` : ''}${d.window ? ` · ${esc(d.window)}` : ''}`
    + `${d.detail ? ` — ${esc(d.detail)}` : ''}</div>`).join('');
  const rows = creditEntryNotes(entries);
  return `<details class="collapse collapse-arrow tech credit-tech" data-layer="3">
    <summary class="mb-4 border-b border-base-300 py-2.5 text-sm font-semibold">统计明细</summary>
    ${warnLines}
    ${rows}
    <p class="sub mt-4">仅作区间估计，不与上面的月额度百分比数字并列；账号级总额无请求级扣费归因，网关外消耗不可观测，样本仍在积累。口径：输入 + 输出 + 缓存读写（网关内全部 token）。</p>
  </details>`;
}

/**
 * One model row of a credit account, first screen. The median is the
 * estimator's additive distribution value: it is shown even when the gate
 * withheld a single rate, and labelled by its sample count and volatility
 * instead of being dressed up as a precise conversion.
 */
function creditModelRow(e) {
  const samples = Number(e.samples) || 0;
  const median = isNil(e.p50) ? e.tokens_per_credit : e.p50;
  const medianText = isNil(median) ? '—' : groupedInt(median);
  const rangeText = `${isNil(e.min) ? '—' : groupedInt(e.min)}–${isNil(e.max) ? '—' : groupedInt(e.max)}`;
  const sampleText = samples < 3 ? `样本不足（${samples} 个）` : `${groupedInt(samples)} 样本`;
  const volatile = !isNil(e.cv) && Number(e.cv) > 0.3;
  return `<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">`
    + `<span class="whitespace-nowrap text-sm">${esc(e.model || '')}</span>`
    + `<span class="text-xs tabular-nums">中位 ${esc(medianText)} token/积分 · 区间 ${esc(rangeText)} · ${esc(sampleText)}`
    + `${volatile ? ' · 波动大 · 仅参考' : ''}</span></div>`;
}

/**
 * A credit (pay-as-you-go) account card: the account has a main credits
 * window, so there is no token month quota to estimate — the card shows the
 * credits actually used, the bar, the reset day, and one row per model with
 * the observed token-per-credit distribution. No month number, no waiting
 * badge: credits are spent as they are spent.
 */
export function renderCreditCard(monthly, windows, creditEntries = [], options = {}) {
  const pin = monthly && monthly.pin;
  const id = `credit-${String(pin).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  // A-24 / D-69 (v1.3.0): the card header leads with the real account name
  // when there is one; the alias stays visible on the second line (the alias
  // is how the report JSON, the logs and the store name this pin).
  const display = typeof (options.account || {}).display_name === 'string'
    && options.account.display_name ? options.account.display_name : null;
  const headName = display || pin;
  const mine = (Array.isArray(windows) ? windows : [])
    .filter((w) => w && w.unit === 'credits' && w.aside === false);
  const mainWin = mine[0] || null;
  const limit = mainWin && Number.isFinite(Number(mainWin.limit)) ? Number(mainWin.limit) : null;
  const usedPct = mainWin && !isNil(mainWin.used_pct) ? Number(mainWin.used_pct) : null;
  const used = (limit !== null && usedPct !== null && Number.isFinite(usedPct))
    ? Math.round(limit * usedPct / 100) : null;
  const progress = mainWin
    ? progressHtml(mainWin.used_pct,
      resetDayText(mainWin.resets_at, options.tzOffsetMinutes, options.nowMs))
    : '';
  const modelEntries = (Array.isArray(creditEntries) ? creditEntries : [])
    .filter((e) => e && e.model)
    .sort((a, b) => String(a.model).localeCompare(String(b.model)));
  const modelRows = modelEntries.length
    ? `<div class="mt-3 flex flex-col gap-1">${modelEntries.map(creditModelRow).join('')}</div>`
    : '<p class="sub mt-3">网关内还没有这个账号的 token 流水，算不出 token/积分</p>';
  const notes = creditEntryNotes(modelEntries);
  const fold = notes
    ? `<details class="collapse collapse-arrow tech" data-layer="3">
      <summary class="mb-4 border-b border-base-300 py-2.5 text-sm font-semibold">统计明细</summary>
      ${notes}
      <p class="sub mt-4">仅作区间估计；口径：输入 + 输出 + 缓存读写（网关内全部 token）。网关外消耗不可观测。</p>
    </details>` : '';
  const whyHtml = `<div class="why mt-4 mb-4 grid gap-3 sm:grid-cols-2" data-layer="2">`
    + `<div class="why-fact rounded-xl bg-base-200 p-3"><div class="sub">计费方式</div>`
    + `<div class="mt-1 text-sm">按量积分</div></div>`
    + `<div class="why-fact rounded-xl bg-base-200 p-3"><div class="sub">统计范围</div>`
    + `<div class="mt-1 text-sm">只统计网关记录到的 token，网关外消耗看不到</div></div></div>`;
  return `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct credit-card" id="${esc(id)}">
    <input type="checkbox" class="acct-toggle" aria-label="展开账号明细" />
    <div class="collapse-title card-body py-4 pl-4 pr-10">
      <h2 class="card-title flex flex-wrap items-start justify-between gap-3">
        <span class="flex min-w-0 items-center gap-3">
          <span class="avatar-cell flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary text-sm font-bold text-primary-content" aria-hidden="true">${esc(initialsOf(pin))}</span>
          <span class="flex min-w-0 flex-1 flex-col gap-1">
            <span class="flex flex-nowrap items-center gap-2">
              <span class="acct-name min-w-0 truncate text-base font-semibold sm:text-xl">${esc(headName)}</span>
              <span class="badge badge-ghost shrink-0 whitespace-nowrap">积分口径</span>
            </span>
            ${kindLine(display ? `按量积分 · ${aliasLine(pin)}` : '按量积分')}
          </span>
        </span>
        <span class="flex shrink-0 flex-col items-end text-right">
          <span class="sub">已用积分</span>
          <span class="text-[32px] font-extrabold leading-none tabular-nums value">${used === null ? '—' : esc(groupedInt(used))} / ${limit === null ? '—' : esc(groupedInt(limit))} <span class="text-sm font-semibold">积分</span></span>
        </span>
      </h2>
      ${progress}
      <p class="sub mt-2">积分按量计费，token 含输入、输出与缓存读写，只统计网关内，不折算成 token 月额度</p>
      ${modelRows}
    </div>
    <div class="collapse-content min-w-0 px-4 pb-4 max-sm:px-3">
    ${whyHtml}
    ${fold}
    </div>
  </div>`;
}

/**
 * A quota-card READ failure card: the vendor refused the read (for example a
 * sign-in that must be renewed). The first screen says the fix in one
 * sentence; the vendor's own error text stays behind the fold. No number is
 * promised and no waiting badge is shown — waiting cannot fix a sign-in.
 */
export function renderReadFailedCard(monthly, errorText, options = {}) {
  const pin = monthly && monthly.pin;
  const id = `readfailed-${String(pin).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  // A-24 / D-69 (v1.3.0): same header rule as the credit card — the real name
  // leads, the alias rides the second line.
  const display = typeof (options.account || {}).display_name === 'string'
    && options.account.display_name ? options.account.display_name : null;
  const headName = display || pin;
  const fold = `<details class="collapse collapse-arrow tech" data-layer="3">
      <summary class="mb-4 border-b border-base-300 py-2.5 text-sm font-semibold">统计明细</summary>
      <p class="sub">额度卡错误原文：</p>
      <p class="mt-1 text-sm break-all">${esc(errorText || '窗口读取失败')}</p>
    </details>`;
  const whyHtml = `<div class="why mt-4 mb-4 grid gap-3 sm:grid-cols-2" data-layer="2">`
    + `<div class="why-fact rounded-xl bg-base-200 p-3"><div class="sub">处理</div>`
    + `<div class="mt-1 text-sm">在 magpie 重新登录这个账号，登录恢复后下一次读取会恢复。</div></div></div>`;
  return `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct read-failed-card" id="${esc(id)}">
    <input type="checkbox" class="acct-toggle" aria-label="展开账号明细" />
    <div class="collapse-title card-body py-4 pl-4 pr-10">
      <h2 class="card-title flex flex-wrap items-start justify-between gap-3">
        <span class="flex min-w-0 items-center gap-3">
          <span class="avatar-cell flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary text-sm font-bold text-primary-content" aria-hidden="true">${esc(initialsOf(pin))}</span>
          <span class="flex min-w-0 flex-1 flex-col gap-1">
            <span class="flex flex-nowrap items-center gap-2">
              <span class="acct-name min-w-0 truncate text-base font-semibold sm:text-xl">${esc(headName)}</span>
              <span class="badge badge-error shrink-0 whitespace-nowrap">读取失败</span>
            </span>
            ${display ? kindLine(aliasLine(pin)) : ''}
          </span>
        </span>
      </h2>
      <p class="mt-2 text-sm">读取失败，需要在 magpie 重新登录该账号</p>
    </div>
    <div class="collapse-content min-w-0 px-4 pb-4 max-sm:px-3">
    ${whyHtml}
    ${fold}
    </div>
  </div>`;
}

export function renderAccountCard(monthly, windows, models, account = {}, caveat = null, options = {}) {
  const trust = trustOf(monthly);
  // A-11 / D-49: "accumulating" is not "unestimable". The card says so in the
  // slot where the number would be, and the previous instance's figure is not
  // offered as a stand-in — an old-era number must never take the new one's
  // place (that is the whole point of the epoch).
  const accumulating = isAccumulating(monthly);
  const id = `acct-${String(monthly.pin).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const name = monthly.pin;
  // A-24 / D-69 (v1.3.0): the real account name leads the title when there is
  // one; the pin keeps its old place when there is not (and for `kind:'key'`,"
  // where display_name is null by rule, nothing changes at all).
  const display = typeof account.display_name === 'string' && account.display_name
    ? account.display_name : null;
  const headName = display || name;
  // No number of its own — but the previous window instance has one, and the
  // reader was just looking at it. It comes back as 「上一期」, never as this
  // period's number (see humanize.previousInstanceOf).
  const prev = trust === 'unknown' && !accumulating ? previousInstanceOf(monthly) : null;
  const prevText = prev ? previousInstanceText(prev, options) : null;
  const reliability = trust === 'unknown' ? [] : reliabilityPhrases(monthly);
  const noNumber = accumulating || trust === 'unknown';
  // A-22 ③ (v1.1.0): the long `headlineSentence` is GONE from layer 1. It says
  // the same thing, word for word, at the top of layer 2 (`whySummary` below) —
  // nothing is lost, only the first screen stops repeating the number.
  const sentence = accumulating
    ? ''
    : noNumber
      ? noNumberConclusion(monthly)
      : headlineSentence(monthly, { mult: monthly.source_mult, reliability });
  const bandLine = trust === 'unknown' ? null : bandText(monthly);

  // A-22 ②: the value block. Label above, 32px number, band as a 12px
  // secondary line — never competing with the number for the same size.
  const valueBlock = accumulating
    ? ''
    : trust === 'unknown'
      ? '<span class="acct-no-number text-base font-semibold sub">没有数字</span>'
      : '<span class="sub">推算月额度</span>'
        + `<span class="text-[32px] font-extrabold leading-none tabular-nums value">${esc(humanTokens(monthly.quota_month))}</span>`
        + (bandLine ? `<span class="band sub tabular-nums">${esc(bandLine)}</span>` : '');

  // While the era is young the quota card may not have been read yet, so the
  // account's own "billing kind" is not known either. Saying it has no window
  // would be a claim about the account; saying the reading has not arrived is a
  // claim about the epoch, which is the true one.
  const kindText = accumulating && !(windows || []).length
    ? '还没读到额度卡' : billingOf(account, windows);
  // v0.5.9: when the kind chip and the one conclusion say the same thing
  // (「没有额度窗口」), print the conclusion once, not twice, on the first screen.
  const kindBits = [];
  if (kindText && kindText !== sentence) kindBits.push(kindText);
  // A-22 ②: the window and the dominant model are the secondary small text of
  // the identity block (which account · which window · which model).
  if (!noNumber && monthly.basis_window) kindBits.push(`${windowZh(monthly.basis_window)}窗口`);
  if (!noNumber) {
    const dominant = (Array.isArray(models) ? models : [])
      .map((m) => m && m.model ? m : null)
      .filter(Boolean)
      .sort((a, b) => (Number(b.share_pct) || 0) - (Number(a.share_pct) || 0))[0];
    if (dominant) kindBits.push(dominant.model);
  }
  // A-24 / D-69 (v1.3.0): when the title is a real name the alias joins the
  // identity line's segments, so the card stays addressable by its pin. The
  // kind chips themselves are unchanged.
  if (display) kindBits.unshift(aliasLine(name));
  const kindHtml = kindBits.length ? kindLine(kindBits.join(' · ')) : '';

  // A-22 ②: the usage bar. v1 reads the BASIS window's own `used_pct` and
  // `resets_at` (the fields `whyLines` already uses) — nothing is derived here.
  const mine = (windows || []).filter((w) => w && w.name === monthly.basis_window);
  const basisWin = mine.find((w) => w.status === 'ok') || mine[0] || null;
  const progress = basisWin
    ? progressHtml(basisWin.used_pct,
      resetDayText(basisWin.resets_at, options.tzOffsetMinutes, options.nowMs))
    : '';

  // A-21 ⑨ (v1.0.1): the first screen is a DaisyUI `collapse-title` that also
  // carries `card-body > card-title` at the documented nesting level. Tailwind
  // utilities (flex/gap/items-center/justify-between/min-w-0) replace the old
  // old account grid custom classes. The outer `collapse` opens on its
  // checkbox — native, no JS.
  const summary = `<div class="collapse-title card-body py-4 pl-4 pr-10">
      <h2 class="card-title flex flex-wrap items-start justify-between gap-3">
        <span class="flex min-w-0 items-center gap-3">
          <span class="avatar-cell flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary text-sm font-bold text-primary-content" aria-hidden="true">${esc(initialsOf(name))}</span>
          <span class="flex min-w-0 flex-col gap-1">
            <span class="flex flex-nowrap items-center gap-2">
              <span class="acct-name min-w-0 truncate font-semibold">${esc(headName)}</span>
              ${badgeFor(monthly, trust, accumulating)}
            </span>
            ${kindHtml}
          </span>
        </span>
        <span class="flex shrink-0 flex-col items-end text-right">${valueBlock}</span>
      </h2>
      ${noNumber && !accumulating && sentence ? `<p class="acct-says sub">${esc(sentence)}</p>` : ''}
      ${progress}
      ${prevText ? `<span class="acct-prev sub">${esc(prevText)}</span>` : ''}
      ${(options.overlapWith || []).length
    ? `<span class="acct-order sub">带重叠，不可排序：与 ${esc(options.overlapWith.join('、'))} `
      + '的发布带互相重叠，说不出谁更大（B-11）</span>' : ''}
    </div>`;

  // layer 2 — the "why", in sentences, no codes.
  // A-22 ③⑤ (v1.1.0): the deleted layer-1 headline sentence opens layer 2, and
  // the facts below it are a 2-column grid (label 12px, value 14px) instead of
  // four full-width lines. The words are unchanged.
  const gateWhy = accumulating
    ? [
      { label: '口径与门槛', text: accumulationSentence(monthly) },
      ...accumulationWhy(monthly, options),
    ]
    : trust === 'unknown'
      ? unestimableWhy(monthly).filter((lineText) => lineText !== sentence)
      : null;
  const whyLinesHtml = noNumber
    ? ''
    : whyLines(monthly, windows).map((l) => `<div class="why-fact rounded-xl bg-base-200 p-3">`
      + `<div class="sub">${esc(l.label)}</div>`
      + `<div class="mt-1 text-sm">${esc(l.text)}</div></div>`).join('');
  // A-22 ③: layer 2 opens with the sentence the card used to print on layer 1,
  // then the same facts as a 2-column grid. The sentence is a sibling above the
  // grid (not a grid child that spans columns) — one less layout utility class
  // to explain, and it reads as a lead-in rather than as a cell.
  const whyHtml = noNumber
    ? ''
    : `<div class="mt-4 mb-4" data-layer="2">`
      + (sentence ? `<p class="why-summary text-sm">${esc(sentence)}</p>` : '')
      + `<div class="why mt-3 grid gap-3 sm:grid-cols-2">${whyLinesHtml}</div></div>`;

  // layer 3 — every table and aggregate, folded away
  const caveatBlock = caveat
    ? `<div class="caveat"><b>评审标注 · ${esc(CAVEAT_LEVEL_ZH[caveat.level] || caveat.level)}</b>`
      + `${caveat.reviewed_at ? ` <span class="sub">（${esc(caveat.reviewed_at)}）</span>` : ''}`
      + `<div>${esc(plainCaveatText(caveat.zh || caveat.en || ''))}</div>`
      + `${caveat.source ? `<div class="sub">来源：${esc(plainCaveatText(caveat.source))}</div>` : ''}</div>`
    : '';
  // The same fact in layer 3, with the evidence it rests on and the reminder
  // that it is a different period.
  const prevBlock = prevText
    ? `<div class="prev-inst"><b>上一期（不属于本期）</b> 约 ${tok(prev.quota_month)}，`
      + `重置于 ${esc(resetDayText(prev.resets_at, options.tzOffsetMinutes, options.nowMs) || prev.resets_at)}；`
      + `仅供参考，不是本期额度。`
      + `<div class="sub">上一期编号 ${esc(prev.instance)} · ${esc(prev.n)} 个区间 · `
      + `占用合计 ${pctStr(prev.sum_delta)} · token 合计 ${tok(prev.sum_tokens)} · `
      + `按 ${esc(windowZh(prev.source_window))}额度 ×${esc(prev.mult)} 折月</div></div>`
    : '';
  // C-6: this card's code list is built from the same tree the card prints —
  // monthly, windows, models.
  const cardCodes = [...collectCodes({ monthly, windows, models })].sort();
  const gateWhyHtml = gateWhy && gateWhy.length
    ? `<div class="gate-why"><h4>为什么还没有数字（口径与门槛）</h4>`
      + `${gateWhy.map((l) => `<p class="why-line">`
        + (l && l.label
          ? `<span class="why-label">${esc(l.label)}</span>${esc(l.text)}`
          : esc(l)) + `</p>`).join('')}</div>`
    : '';
  const reasons = Array.isArray(monthly.reasons) ? monthly.reasons : [];
  const structural = reasons.some((r) => r === 'amount_window'
    || r === 'no_quota_card' || r === 'account_without_quota_card'
    || r === 'no_interval_source');
  const whyNoNumber = accumulating || structural
    ? ''
    : noNumber
      ? '<p class="sub">还没有读到这个账号的可用数据，暂时算不出数字。</p>'
      : '';
  // For a structural card the empty 统计明细 must not say 「攒够就能出数」
  // either; pass an empty string so the empty-state paragraph is omitted.
  const emptyDetailText = structural ? '' : undefined;
  // A-26 ⑥ (v1.4.2, review v142b): a no-number card can render BOTH
  // 「还没有读到…」 and 「另有 N 段…」; as bare siblings they touched (0px). The
  // wrapper only appears when both exist, so every other card keeps the exact
  // markup it had (the golden report has no such card).
  const noNumberBlock = (whyNoNumber && options.droppedHtml)
    ? `<div class="space-y-4">${whyNoNumber}${options.droppedHtml}</div>`
    : `${whyNoNumber}${options.droppedHtml || ''}`;
  const tech = `<details class="collapse collapse-arrow tech" data-layer="3">
      <summary class="mb-4 border-b border-base-300 py-2.5 text-sm font-semibold">统计明细</summary>
      ${noNumberBlock}
      ${v1DetailHtml(monthly, options.tzOffsetMinutes, emptyDetailText)}
      ${v1ModelTable(models)}
    </details>`;

  return `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="${esc(id)}" data-trust="${esc(trust)}">
    <input type="checkbox" class="acct-toggle" aria-label="展开账号明细" />
    ${summary}
    <div class="collapse-content min-w-0 px-4 pb-4 max-sm:px-3">
    ${whyHtml}
    ${tech}
    </div>
  </div>`;
}

// A-19 ⑨(f): the whole page must be free of banned jargon. Reviewer-authored
// annotations (data/caveats.json) legitimately use words like 实例/误差带; the
// DATA is left untouched, but the rendered text is rewritten to plain words.
function plainCaveatText(s) {
  return String(s == null ? '' : s)
    .replace(/单个离散实例/g, '个别账号的情况')
    .replace(/离散实例/g, '个别账号')
    .replace(/实例/g, '账号')
    .replace(/误差带/g, '参考范围')
    .replace(/含缓存/g, '把各类用量都算进去')
    .replace(/缓存读取\/写入/g, '各类用量')
    .replace(/缓存/g, '用量口径')
    .replace(/纪元/g, '统计起点')
    .replace(/epoch/g, '统计起点');
}

/** The 「现在不能拿去比较的数字」 line: one folded line, not a wall. */
function caveatsFold(caveats) {
  if (!caveats.length) return '';
  const pins = [...new Set(caveats.map((c) => c.pin))];
  return `<details class="collapse collapse-arrow compare-fold"><summary>⚠️ ${pins.length} 个账号暂时不建议拿去横向比较（点开看原因）</summary>
    <ul>${caveats.map((c) => `<li><code>${esc(c.pin)}</code> — `
      + `${esc(CAVEAT_LEVEL_ZH[c.level] || c.level)}：${esc(plainCaveatText(c.zh || c.en || ''))}`
      + `${c.reviewed_at ? `<span class="sub">（评审 ${esc(c.reviewed_at)}）</span>` : ''}</li>`).join('')}</ul>
    <p class="sub">这些是评审标注，不是估算器结论；数字本身照旧由证据给出，不会被改动或抹掉。</p>
  </details>`;
}

/** The whole panel. */
export function renderReport(loaded, options = {}) {
  const report = loaded.report || loaded;
  const meta = report.meta || {};
  const counts = meta.counts || {};
  const accounts = report.accounts || [];
  const monthly = report.monthly || [];
  const models = report.models || [];
  const windows = report.windows || [];
  const diags = (report.diagnostics || []).filter((d) => d.level === 'warn' || d.level === 'error');
  const unjoinedSeries = (report.diagnostics || [])
    .filter((d) => String(d.code || '').startsWith('history_series_unjoined'));

  if (!accounts.length) {
    // A-21 ⑨ (v1.0.1): empty state is a real card > card-body > card-title, no
    // old one-line header text class. Visible text nodes unchanged byte-for-byte.
    return `<div class="card bg-base-100 shadow-sm empty-state">
      <div class="card-body">
      <h2 class="card-title"><span class="stat-value text-xl sm:text-2xl">还没有数据</span></h2>
      <p>数据库里没有账号，也没有额度卡，所以这里不显示任何数字（没有数据不是 0）。</p>
      <details class="collapse collapse-arrow tech mt-3"><summary class="mb-4 border-b border-base-300 py-2.5 text-sm font-semibold">怎么让它有数据</summary>
        <p class="sub">采集器需要先完成一次只读拉取（accounts / quotas / history / usage）。在插件宿主里它随页面启动；
        独立运行时用 <code>bun src/cli.mjs collect --base …</code>，或在服务里等首次采集完成。</p>
      </details>
      </div>
    </div>`;
  }

  // B-9: the ⓘ sentence carries a number, so it is the report's own share, not
  // a constant typed into the page. Empty windows contribute nothing.
  let mixRead = 0;
  let mixTotal = 0;
  for (const m of monthly) {
    const mix = m && m.basis_mix;
    if (!mix || !mix.total) continue;
    mixRead += Number(mix.cache_read || 0);
    mixTotal += Number(mix.total || 0);
  }
  const collectionForInfo = options.collection || (meta.runtime && meta.runtime.collection) || null;
  const cardOptions = { ...options, cacheReadShare: mixTotal ? mixRead / mixTotal : null,
    // C-6 / QA Q-2 (v0.5.6): the collector's raw failure text (`partial:
    // server_error after 1 pages; resumes at offset 1`, `budget_exceeded`, …)
    // carries real reason codes, so it goes to the ⓘ fold (layer 3) and the
    // alert says what happened in Chinese. This option is how it gets there.
    collectionError: collectionForInfo && collectionForInfo.interrupted
      && collectionForInfo.last_error ? String(collectionForInfo.last_error) : null,
    // B-3 (v0.5.3): the epoch's two token bases are stated where the rest of the
    // data's provenance is stated, not only in the JSON
    // A-19 ⑪: the ⓘ 「多久读一次」 uses the real v2 cadence when present.
    intervalSeconds: report.v2 && report.v2.interval_seconds,
    epoch: report.epoch || null };
  const clock = clockText(meta.collected_at, options.tzOffsetMinutes);

  // D-42 #4: the first line answers "how old is this data?" from the newest
  // usage row, not from the moment this report was assembled. The two were the
  // same thing until v0.4.5, which is how five hours of a dead collector still
  // looked like a fresh page. D-41 #6: and it says whether the sampler is
  // reading the vendor right now.
  const fresh = (meta.runtime && meta.runtime.data_freshness)
    || options.freshness || null;
  const sampling = (meta.runtime && meta.runtime.sampling) || options.sampling || null;
  const dataThrough = fresh && fresh.data_through ? fresh.data_through : meta.collected_at;
  const dataClock = dataThrough ? clockText(dataThrough, options.tzOffsetMinutes) : null;

  // D-44 #2: is the pull still running? "Interrupted, backing off, next try at
  // X" is a fact about *collection*, not about the numbers, so it belongs in the
  // first screen — a reader must not have to open a fold to learn that the panel
  // has stopped updating. `collection` comes from `/health` (live) or from
  // `meta.runtime` (as built), never from the report's build time.
  const collection = collectionForInfo;
  const interrupted = Boolean(collection && collection.interrupted);
  const retryClock = collection && collection.next_attempt_at
    ? clockText(collection.next_attempt_at, options.tzOffsetMinutes) : null;
  const retryText = collection && collection.seconds_until_retry !== null
    && collection.seconds_until_retry !== undefined
    ? (collection.seconds_until_retry < 60
      ? `约 ${Math.max(1, Math.round(collection.seconds_until_retry))} 秒后`
      : `约 ${Math.round(collection.seconds_until_retry / 60)} 分钟后`)
    : null;
  // A-10: a failing sustained read is not a numbers problem (the numbers on the
  // page are still the last good ones), but it is a *freshness* problem, so it
  // is said in the first screen as an alert — with the reason in words, the next
  // attempt, and the one fact that matters most: nothing was written to fill
  // the gap.
  const samplingDown = Boolean(sampling && sampling.degraded && sampling.sustained_live);
  const samplingRetry = samplingDown && sampling.next_retry_at
    ? clockText(sampling.next_retry_at, options.tzOffsetMinutes) : null;
  const samplingReason = samplingDown ? liveFailurePhrase(sampling.degraded_reason) : null;
  // A-23 ⑨ (v1.2.1): the header is built before the cards, so the sets that
  // decide which kind of card an account gets are computed here, once, and
  // the card flow below reuses them. The error text source is the report
  // diagnostics (`window_failed` detail, attached by the report builder from
  // the snapshot card), with a `windows[].error` entry accepted for
  // hand-built reports; a credit pin needs only a main, non-aside credits
  // window (A-23 ⑫, v1.2.2) — a credits entry requires token rows, and an
  // account with a main window but no gateway token rows still renders its
  // credit card (production vendor-e/acc-2).
  const winsByPin = new Map();
  for (const w of windows) {
    if (!winsByPin.has(w.pin)) winsByPin.set(w.pin, []);
    winsByPin.get(w.pin).push(w);
  }
  const v2ByPin = new Map();
  // v0.8.5 (SPEC 403da9f, A-17⑤): keep EVERY v2 account, not only the ones
  // that published a number. A guard-drop leaves status `not_estimable` with
  // `dropped.sampling_gap=N` and NO v2 card on the page; that is exactly when
  // the reader most needs the cause. We never substitute a v2 number here —
  // `renderV2Card` is still gated on `status==='ok'` + a number below.
  if (report.v2 && Array.isArray(report.v2.accounts)) {
    for (const a of report.v2.accounts) {
      if (a && a.pin) v2ByPin.set(a.pin, a);
    }
  }
  const cardErrorByPin = new Map();
  for (const d of (report.diagnostics || [])) {
    if (!d || !d.pin || d.code !== 'window_failed') continue;
    const text = typeof d.detail === 'string' && d.detail ? d.detail
      : (typeof d.error === 'string' && d.error ? d.error : null);
    if (text && !cardErrorByPin.has(String(d.pin))) cardErrorByPin.set(String(d.pin), text);
  }
  for (const w of windows) {
    if (w && w.pin && typeof w.error === 'string' && w.error
      && !cardErrorByPin.has(String(w.pin))) cardErrorByPin.set(String(w.pin), w.error);
  }
  const creditEntriesByPin = new Map();
  for (const e of ((report.credits && report.credits.entries) || [])) {
    if (!e || !e.pin) continue;
    if (!creditEntriesByPin.has(String(e.pin))) creditEntriesByPin.set(String(e.pin), []);
    creditEntriesByPin.get(String(e.pin)).push(e);
  }
  const creditPins = new Set();
  for (const [pin, wins] of winsByPin) {
    const hasMain = (wins || []).some(
      (w) => w && w.unit === 'credits' && w.aside === false);
    if (hasMain) creditPins.add(String(pin));
  }
  const monthlyByPin = new Map();
  for (const m of monthly) {
    if (m && m.pin) monthlyByPin.set(String(m.pin), m);
  }
  // Which pins the card flow will ACTUALLY render as each kind, following the
  // same precedence as the card map below: a v2 number card replaces a blank
  // v1 card first, then a read-failed card, then a credit card (A-23 ⑫:
  // a pin with both a 401 and a main credits window shows the read failure).
  const v2Substituted = (pin) => {
    const v2 = v2ByPin.get(pin);
    const m = monthlyByPin.get(pin);
    return Boolean(v2 && v2.status === 'ok' && !isNil(v2.quota_month)
      && m && isNil(m.quota_month));
  };
  const renderedFailedPins = new Set([...cardErrorByPin.keys()]
    .filter((pin) => monthlyByPin.has(pin) && !v2Substituted(pin)));
  const renderedCreditPins = new Set([...creditPins]
    .filter((pin) => monthlyByPin.has(pin) && !v2Substituted(pin)
      && !renderedFailedPins.has(pin)));
  // "出数 N" counts the accounts that actually show a number on this page —
  // the v1 estimates plus the v2 small-interval ones (B-15). A credit card
  // shows a number (used/limit credits), so it counts too; a read-failed
  // card shows no number, so a token figure behind it does not. The page
  // can therefore never say 出数 0 above cards that carry numbers (A-23 ⑨).
  const publishedPins = new Set();
  for (const m of monthly) {
    if (m && !isAccumulating(m) && trustOf(m) !== 'unknown' && !isNil(m.quota_month)) {
      publishedPins.add(String(m.pin));
    }
  }
  for (const a of v2ByPin.values()) {
    if (a && a.status === 'ok' && !isNil(a.quota_month)) publishedPins.add(String(a.pin));
  }
  for (const pin of renderedCreditPins) publishedPins.add(pin);
  for (const pin of renderedFailedPins) publishedPins.delete(pin);
  const accountsDesc = `共 ${accounts.length} 个账号`
    + (renderedFailedPins.size ? ` · 读取失败 ${renderedFailedPins.size}` : '');
  // A-22 ① (v1.1.0): a REAL KPI strip — three cells, each a short value with a
  // secondary line. A whole Chinese sentence never goes into a `stat-value`;
  // the number a reader wants is the value, the sentence is the `stat-desc`.
  const secs = cadenceSeconds(meta, cardOptions);
  const stale = Boolean(fresh && fresh.stale);
  const emptyFresh = Boolean(fresh && fresh.state === 'empty');
  const ageText = (fresh && fresh.age_text) || agoText(dataThrough, options.nowMs);
  const throughTitle = stale ? '数据停在' : '数据截至';
  const throughValue = emptyFresh || !dataClock ? '—' : dataClock;
  const throughDesc = emptyFresh
    ? '还没有采到用量数据'
    : ([ageText, stale ? '数据不新' : null].filter(Boolean).join(' · ') || '时间未知');
  let statusValue;
  let statusDesc;
  if (interrupted) {
    statusValue = '采集中断';
    statusDesc = retryClock ? `下次重试 ${retryClock}` : '正在退避重试';
  } else if (samplingDown) {
    statusValue = '更新失败';
    statusDesc = samplingRetry ? `下次重试 ${samplingRetry}` : '正在重试';
  } else if (sampling && (sampling.sustained_live || sampling.live_mode === 'sustained')) {
    statusValue = '正在更新';
    const today = Number(sampling.live_reads_today);
    statusDesc = Number.isFinite(today) ? `今日 ${today} 次 · 每 ${secs} 秒` : `每 ${secs} 秒`;
  } else if (sampling) {
    statusValue = sampling.burst_active ? '正在更新' : '等待更新';
    statusDesc = `每 ${secs} 秒`;
  } else {
    statusValue = '只读';
    statusDesc = `每 ${secs} 秒读一次`;
  }
  const coverageWarn = Boolean((meta.request || {}).coverage_short);
  // D-52 #1: right after an upgrade the pull certificate is still the pre-epoch
  // one, so the count cannot reconcile and every number is withheld — but the
  // cause is "the next pull re-certifies the era", not a broken page. In that
  // one transitional state the first screen speaks one language only (积累中, the
  // epoch line, and this ⓘ label); 「快照未对账」 would be a second, contradictory
  // answer sitting beside it. The code keeps its Chinese note in the diagnostics
  // fold (layer 3), where a technical detail belongs.
  const certificatePending = (report.diagnostics || [])
    .some((d) => d && d.code === 'epoch_certificate_pending');
  const infoFlag = [coverageWarn ? '分页覆盖不足' : null,
    meta.snapshot_complete === false && !certificatePending ? '快照未对账' : null,
    certificatePending ? '数据刚更新，还在核对' : null]
    .filter(Boolean).join(' · ');

  // C-6 / QA Q-2 (v0.5.6): layer 2 speaks Chinese. `collection.last_error` is the
  // collector's own message — `partial: server_error after 1 pages; resumes at
  // offset 1`, `budget_exceeded`, a joined `summary.errors` — i.e. it carries real
  // reason codes, and 0.5.5 printed it here verbatim. The raw string now lives in
  // the ⓘ fold (layer 3, `options.collectionError`), and this line says what
  // happened without a code in it.
  const interruptedText = !interrupted ? null
    : String(collection.last_error || '').startsWith('partial:')
      ? '上次采集只完成了一部分，已从中断处续读'
      : '上次采集没有成功';
  // A-22 ① (v1.1.0): the page title appears exactly once, ⓘ sits on the same
  // row as the title, and the KPI strip below it carries 出数账号 / 数据截至 /
  // 更新状态. Each `stat-value` is a short value, never a sentence.
  const header = `<header class="page-head">
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <h1 class="text-2xl font-bold tracking-tight">订阅额度</h1>
        <p class="sub mt-1">本地只读记录里推算的月可用量 · 估算值，不是精确额度</p>
      </div>
      <details class="info">
        <summary class="btn btn-ghost btn-xs info-btn">ⓘ 关于这份数据${infoFlag ? `（${esc(infoFlag)}）` : ''}</summary>
        ${infoHtml(meta, counts, cardOptions)}
      </details>
    </div>
    <div class="stats stats-vertical sm:stats-horizontal mt-4 w-full shadow" id="kpi">
      ${statCell('accounts', '出数账号', String(publishedPins.size), accountsDesc)}
      ${statCell(stale ? 'through-stale' : 'through', throughTitle, throughValue, throughDesc)}
      ${statCell('status', '更新状态', statusValue, statusDesc)}
    </div>
  </header>
  ${interrupted
    ? `<p class="alert alert-warning">⚠️ 采集连续失败 ${esc(collection.consecutive_failures)} 次：`
      + `${esc(interruptedText)}（详情见 ⓘ）。`
      + `正在退避${retryClock ? `，下次重试 ${esc(retryClock)}` : ''}`
      + `${retryText ? `（${esc(retryText)}）` : ''}`
      + `，最长每 ${esc(Math.round((collection.backoff_max_seconds || 900) / 60))} 分钟试一次，`
      + '<b>不会永久停止</b>；数据时间以第一行为准。</p>' : ''}
  ${samplingDown
    ? `<p class="alert alert-warning">⚠️ 数据更新连续失败 ${esc(sampling.backoff
      ? sampling.backoff.consecutive_failures : '?')} 次：${esc(samplingReason)}。`
      + `正在重试${samplingRetry ? `，下次 ${esc(samplingRetry)}` : ''}`
      + '（间隔从 30 秒起、最长 15 分钟一次，不会停）。'
      + '<b>这段时间没有记录新数据</b>；页面上的数字仍是上一次读到的。</p>' : ''}
  ${meta.snapshot_complete === false && !certificatePending
    ? '<p class="alert alert-warning">⚠️ 快照没有对账：所有数字都被抑制，先修分页/计数问题。</p>' : ''}
  ${coverageWarn
    ? '<p class="alert alert-warning soft">⚠️ 这次记录不完整，数字只作参考：可能偏小。详情见 ⓘ。</p>' : ''}
  ${unjoinedSeries.length
    ? `<details class="collapse collapse-arrow compare-fold"><summary>⚠️ ${unjoinedSeries.length} 条采样序列没接上账号，没有参与估计</summary>
      <ul>${unjoinedSeries.map((d) => '<li><code>' + esc(d.pin) + '</code>'
        + (d.code === 'history_series_unjoined_native_label'
          ? ' — 采样器默认标签 <code>&lt;provider&gt;/native</code>，导出时用 <code>--pin-map</code> 指到账号 pin'
          : '') + '</li>').join('')}</ul>
      <p class="sub">没有接上的序列不拼接、也不当成 0。</p>
    </details>` : ''}`;

  const acctByPin = new Map(accounts.map((a) => [a.pin, a]));
  const modelsByPin = new Map();
  for (const m of models) {
    if (!modelsByPin.has(m.pin)) modelsByPin.set(m.pin, []);
    modelsByPin.get(m.pin).push(m);
  }
  const caveats = loaded.caveats || report.caveats || [];
  const caveatByPin = new Map(caveats.map((c) => [c.pin, c]));

  // SPEC B-11 / D-32 #3: the list is ordered by the **point estimate**,
  // descending. Two accounts whose published bands share a value cannot be
  // ordered, so they form one group: the group is placed by its own best
  // number, its members keep pin order, and each of them says
  // 「带重叠，不可排序」. Accounts with no number come last, in pin order —
  // that part is not a ranking, it is the list of what could not be estimated.
  const banded = monthly.filter((m) => m && m.status === 'ok'
    && !isNil(m.quota_month)
    && !isNil(m.quota_month_low) && !isNil(m.quota_month_high));
  const parent = new Map(banded.map((m) => [String(m.pin), String(m.pin)]));
  const find = (x) => {
    let cur = x;
    while (parent.get(cur) !== cur) cur = parent.get(cur);
    return cur;
  };
  const union = (x, y) => {
    const a = find(x);
    const b = find(y);
    if (a !== b) parent.set(a, b);
  };
  for (let i = 0; i < banded.length; i += 1) {
    for (let j = i + 1; j < banded.length; j += 1) {
      const a = banded[i];
      const b = banded[j];
      // any shared value the two bands both admit: neither number can be said
      // to be the larger one
      if (Number(a.quota_month_low) <= Number(b.quota_month_high)
          && Number(b.quota_month_low) <= Number(a.quota_month_high)) {
        union(String(a.pin), String(b.pin));
      }
    }
  }
  const groups = new Map();
  for (const m of banded) {
    const root = find(String(m.pin));
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(m);
  }
  const byPin = (a, b) => String(a.pin).localeCompare(String(b.pin));
  const orderedGroups = [...groups.values()].sort((ga, gb) => {
    const top = (g) => Math.max(...g.map((m) => Number(m.quota_month)));
    return top(gb) - top(ga) || byPin(ga[0], gb[0]);
  });
  const overlapByPin = new Map();
  const overlapGroups = orderedGroups.filter((g) => g.length > 1);
  for (const g of overlapGroups) {
    const pins = g.map((m) => String(m.pin)).sort();
    for (const pin of pins) overlapByPin.set(pin, pins.filter((x) => x !== pin));
  }
  const rest = monthly.filter((m) => !banded.includes(m)).sort((a, b) => {
    const rank = (m) => ({ trusted: 0, reference: 1, unknown: 2 }[trustOf(m)]);
    return rank(a) - rank(b) || byPin(a, b);
  });
  const ordered = [
    ...orderedGroups.flatMap((g) => (g.length > 1 ? [...g].sort(byPin) : g)),
    ...rest,
  ];
  // B-11: overlap is a *group* relation (A~B and B~C put three accounts in one
  // group), so the sentence must not presume a pair — v0.4.2 said 「两边」 for a
  // three-member group, which is simply false about the data.
  const overlapNote = overlapGroups.length
    ? `<p class="sub order-note">发布带重叠，不可排序：${overlapGroups
      .map((g) => g.map((m) => esc(m.pin)).join(' 与 ')).join('；')}`
      + ' —— 这些账号的发布带互相重叠（A 与 B、B 与 C 会让三个账号并成一组），'
      + '谁更大无法从这份数据判断（B-11）。</p>'
    : '';
  // D-57 (v0.5.7): a single live 30-min interval can publish a number that the
  // v1 estimator (unchanged, golden-backed) refuses. When v1 has no number but
  // report.v2 has one, show the v2 card in its place — an all-blank page is the
  // exact thing the user rejected. Accounts v1 can estimate keep their v1 card
  // untouched (D-33: v2 never overwrites a golden number). (v2ByPin is
  // computed above, beside publishedPins.)
  // A-22 ④ (v1.1.0): a STRUCTURAL no-number account (按量 / 没有额度卡 / 没有
  // 区间来源) leaves the card flow and becomes one compact row under 「暂无数字」.
  // An account the v2 path can still price keeps its card — the number wins.
  // Credit accounts and card-read failures leave the compact-row flow too:
  // a credit account (a main, non-aside credits window, entry or not)
  // renders its own card, and a read failure renders the re-login card. The
  // error text source is the report diagnostics (`window_failed` detail,
  // attached by the report builder from the snapshot card), with a
  // `windows[].error` entry accepted for hand-built reports.
  // (cardErrorByPin / creditEntriesByPin / creditPins are computed above,
  // beside publishedPins, so the KPI strip and the cards cannot disagree.)
  const structuralPins = new Set();
  for (const m of ordered) {
    if (!m || !isNil(m.quota_month) || isAccumulating(m)) continue;
    const v2 = v2ByPin.get(String(m.pin));
    if (v2 && v2.status === 'ok' && !isNil(v2.quota_month)) continue;
    if (creditPins.has(String(m.pin)) || cardErrorByPin.has(String(m.pin))) continue;
    const reasons = Array.isArray(m.reasons) ? m.reasons : [];
    if (reasons.some((r) => r === 'amount_window' || r === 'no_quota_card'
      || r === 'account_without_quota_card' || r === 'no_interval_source')) {
      structuralPins.add(String(m.pin));
    }
  }
  const cardList = ordered.filter((m) => !structuralPins.has(String(m.pin)));
  const rowList = ordered.filter((m) => structuralPins.has(String(m.pin)));
  const noNumberSection = rowList.length
    ? `<section id="no-number" class="mt-6">
    <h2 class="mb-2 text-sm font-semibold">暂无数字 · ${esc(rowList.length)} 个账号</h2>
    <ul class="divide-y divide-base-300 overflow-hidden rounded-2xl border border-base-300 bg-base-100 shadow-sm">
      ${rowList.map((m) => compactRow(m, acctByPin.get(m.pin) || {},
    winsByPin.get(m.pin) || [])).join('')}
    </ul>
    <p class="sub mt-2">这些账号没有可折算月额度的窗口；不拿 0 冒充，原因写在各自那一行。</p>
  </section>`
    : '';
  const cards = cardList.map((m) => {
    const v2 = v2ByPin.get(String(m.pin));
    // A-24 / D-69: every card gets the account's own row, so the header can
    // lead with its display name (the alias stays on the second line).
    const cardAcct = { ...cardOptions, account: acctByPin.get(String(m.pin)) || {} };
    // C1 (v0.8.1): the cadence phrase comes from the report, never a constant.
    // D-33 / D-57: a v2 number only ever replaces a v1 card that has none.
    if (v2 && v2.status === 'ok' && !isNil(v2.quota_month) && isNil(m.quota_month)) {
      return renderV2Card(v2, { ...cardAcct, intervalSeconds: report.v2 && report.v2.interval_seconds });
    }
    if (cardErrorByPin.has(String(m.pin))) {
      return renderReadFailedCard(m, cardErrorByPin.get(String(m.pin)), cardAcct);
    }
    if (creditPins.has(String(m.pin))) {
      return renderCreditCard(m, winsByPin.get(m.pin) || [],
        creditEntriesByPin.get(String(m.pin)) || [], cardAcct);
    }
    // v0.8.5 (SPEC 403da9f, A-17⑤): the v1 card's layer-3 fold also carries
    // the matching v2 account's dropped counters, in EVERY v2 no-number state
    // (`not_estimable` / `accumulating`), including when v1 itself publishes a
    // number. Key on the v2 account's OWN number, not v1's — the counters are
    // why the v2 path went blank. Layers 1/2 stay conclusion-only (A-14): the
    // summary rides inside the `<details data-layer="3">` fold below.
    const v2NoNumber = v2 && (v2.status !== 'ok' || isNil(v2.quota_month));
    // A-19 ⑭ (v0.9.3): a v1 card must show the dropped-loss line too. In real
    // reports the loss lives in `monthly[].interval.dropped` (vendor-a
    // outside_log:150, vendor-d outside_log:24) — before this the line only
    // appeared on a v2 no-number card, so a reader looking at the v1 cards they
    // actually see had no idea anything was discarded. Prefer the v1 card's own
    // counters; fall back to a blank v2 account's counters only when v1 reports
    // no loss. Both go through the A-19 ⑭ whitelist (sampling_gap and friends
    // are NOT 「数据不完整」). Exactly one line per card.
    const v1Dropped = m.interval && m.interval.dropped;
    const sourceDropped = droppedLossCount(v1Dropped) > 0 ? v1Dropped
      : (v2NoNumber ? (v2.dropped || {}) : null);
    const droppedHtml = sourceDropped ? droppedHtmlFrom(sourceDropped) : '';
    return renderAccountCard(
      m, winsByPin.get(m.pin) || [], modelsByPin.get(m.pin) || [], acctByPin.get(m.pin) || {},
      caveatByPin.get(m.pin) || null,
      { ...cardOptions, overlapWith: overlapByPin.get(String(m.pin)) || [], droppedHtml },
    );
  }).join('');

  return `${header}
  ${overlapNote}
  <main class="cards">${cards}</main>
  ${noNumberSection}
  ${caveatsFold(caveats)}
  ${renderCreditsSection(report.credits, { excludePins: [...renderedCreditPins] })}
  <footer class="footer page-foot">
    <p class="sub">这一页只读：数据来自本地记录，不请求任何外部地址。月额度是估算的可用量，不是月费；没有数字的账号会说明原因，绝不显示 0。</p>
  </footer>`;
}
