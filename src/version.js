// Two versions, because they answer two different questions.
//
// `VERSION` is this plugin package's version — what `/health`, the CLI banner
// and the install docs mean by "0.3.1". `PROTO_VERSION` is the Python reference
// implementation (`mqproto`) this port reproduces, and it is what the report's
// `meta.tool_version` carries: the golden comparison skips that field on
// purpose, and writing the package version there would claim an alignment the
// baseline does not have (golden/provenance.json's `reference.version`).
//
// A change to the estimator moves both; a change to the plugin's surface (a
// port, a path, a page) moves only `VERSION`. v0.4.0 is the first kind: D-27
// puts the method sensitivity into the error band (`monthly[].sensitivity`) and
// D-28/B-9 adds `monthly[].basis_mix`, so the report gained fields and the
// bands widened while every point estimate stayed where it was.

// v1.0.1 (SPEC 48bca7b, A-21⑨): STRUCTURAL refactor — card > card-body >
// card-title mounted at the right nesting level, a native checkbox `collapse`
// replaces the <details> card, the first line becomes `stats > stat`, and all
// old account-grid layout classes are gone (style.css 40 lines). Visible text
// stays byte-identical to 0.9.5; estimator/store/collect/schema/golden unchanged.
// v1.0.0 (SPEC 850c8e8, A-21 / D-66): the panel's visual layer is rebuilt on
// Tailwind CSS 3.4.17 + DaisyUI 4.12.23. card / badge / table / collapse / stats
// now come from the component library; page/style.css keeps only layout, the
// data-layer fold contract and the --magpie-* theme bridge. app.css is built,
// committed and packed (no node_modules on the production host). Every class
// is a complete literal — no `badge-${x}` concatenation. Pure display: not one
// visible string changed (both visible-text checksums byte-identical), no JS
// business logic, estimator, schema, store.js/collect.js or golden headline moved.
// v1.2.2 (SPEC 3c2084f, A-23 ⑫): a credit card is keyed on the main
// credits window alone (windows[] unit='credits' && aside=false), not on a
// credits entry — an account with a main window but no gateway token rows
// renders its credit card with a no-token-rows sentence instead of degrading
// to a compact no-number row, a read failure outranks the credit card, and
// the KPI counts these cards as showing a number. Display only: estimator,
// schema, store.js / collect.js and the golden headlines are untouched.
// v1.2.1 (SPEC 65e8b14, A-23 ⑨⑩⑪): the KPI strip counts every account
// that shows a number (token month accounts plus credit cards; a
// read-failed card never counts) and names the failures in its desc line;
// the footer stops claiming every no-number account says 「不可估」; the
// credit / read-failed card badge stays on the pin's line on narrow
// screens (pin truncates, badge never shrinks). Display only: estimator,
// schema, store.js / collect.js and the golden headlines are untouched.
// v1.3.0 (SPEC 759a6b2, A-24 / ADR D-69): the account cards lead with the
// real account name (`user`/`label` of a `kind === 'account'` entry, never a
// key's masked label), with the alias on the second line. Additive only:
// `aliasAccounts` gains `display_name`, the store adds the column with an
// idempotent migration, the page report carries it as a display-only field
// (the golden path `estimate()` never asks for it, so the Python baseline
// stays byte-identical), and the three card headers consume it.
// v1.4.4 (SPEC e704743, A-28/D-73 + A-29/D-74): account aliases become stable
// for the life of a gateway pin. `account_aliases(pin, alias, provider,
// first_seen_us, last_seen_us)` is seeded once with the pre-1.4.4 sort rule,
// then existing pins keep their alias forever, new pins take max used + 1
// (never a disappeared pin's number), disappeared rows stay with last_seen_us
// frozen, and an account-set change writes one `accounts_changed` event
// (provider + aliases only, never a raw pin). Raw pins live only in that table;
// reports/pages/logs/meta stay alias-only. `tools/reset-alias.mjs <home|db>
// <alias>...` clears the four data tables for named aliases repeatably and
// writes `alias_reset`. A-29 / D-74: the sliding window lower bound becomes
// `max(dataSince, floorMinute(now - 30d))` using the cycle's one clock (same
// `now` as A-27 retention): when `now - 30d <= dataSince` behavior is
// byte-identical, same-cycle order stays reconcile-then-prune, and the next
// cycle stays incremental. No big-table schema change, no row migration, no
// estimator/schema/golden headline move.
// v1.4.3 (SPEC 2e53c9b, A-27/D-72): collection data is kept for 30 days and
// older rows are physically deleted. `horizon = now - 30*86400s`; rows with
// `t < horizon` go from all four time-series tables (usage_rows `t_us`,
// quota_samples `at_us`, credit_samples `at_us`, runs) and rows at or after it
// stay. The prune runs once per collection cycle with that cycle's clock
// (offline/golden replays pass the snapshot as_of), deletes even when an epoch
// is in force (D-54/D-55's no-pruning table is void), leaves `dataSince`, the
// epoch columns and the metadata tables untouched, and records `rule` /
// `horizon` / `removed` / `at` on `/health.retention` plus one
// `retention_prune` events.jsonl entry when rows really went. Store-only: the
// estimator, schema and the golden baseline do not move.
// v1.4.2 (SPEC 55a9e45, A-26/D-71): the account card's detail area gets real
// spacing — collapse-content inset 16px (12px <=640px), 16px between blocks,
// the 「统计明细」 fold header becomes a row (border + padding), the
// 「账号 × 模型」 label becomes a block with margins, table cells get air.
// Layout only: no number, wording, layer visibility or fold behaviour moved.
export const VERSION = '1.4.4';
// v1.4.1 (SPEC 8717a1f, A-25 ①b): the credit card's FRONT sentence states
// the token basis (「积分按量计费，token 含输入、输出与缓存读写，只统计网关内，
// 不折算成 token 月额度」) — the numbers moved 20× under tokens_total, so the
// basis must be readable on the first screen, not only behind the fold. The
// fold's own basis sentence is unchanged. Display-only wording: estimator,
// gate, store and the golden are untouched.
// v1.4.0 (SPEC 0ce8d37, A-25 / ADR D-70): the credit card's token basis
// becomes tokens_total (in + out + cache_read + cache_write), the same four
// fields the token quota path counts (D-24); `reasoning` is still not added
// (a subset of `out`). The gate stays {samples: 3, cv_max: 0.3} — on the
// re-measured post-epoch data every entry's CV sits at 0.67–2.61 under both
// bases, so nothing publishes a single rate; the card keeps showing the
// observed distribution (p50/min/max/samples/CV). Display + estimator basis
// strings only: no schema move, no store change, golden untouched.
// v1.2.0 (SPEC 6f3be35, A-23 / ADR D-68): credit accounts render as cards
// (main credits window used/limit + bar + reset day + one model row each with
// the observed token-per-credit distribution), failed quota-card reads render
// a re-login card and are never softened into accumulating by the epoch gate,
// and `credits.entries[]` gains the additive `p50` (the observed median,
// kept even when the rate gate withholds `tokens_per_credit`). Estimator
// headlines, schema numbers, store.js and collect.js are untouched; the
// card error text rides in report diagnostics (`window_failed` detail),
// attached by the report builder, so the pure converter stays golden-clean.
// v1.1.0 (SPEC 67064b1, A-22 / ADR D-67): the panel is redesigned for reading,
// not for hashing. Header = one <h1> + a three-cell KPI strip (出数账号 /
// 数据截至 / 更新状态); every numbered card grows a usage bar (本窗口已用 +
// reset date, colour by band) and its aggregate becomes a 4-cell summary grid
// instead of a second totals table; the accounts that structurally cannot hold
// a month number (amount_window / no_quota_card / no_interval_source) leave the
// card flow and become compact rows in one 「暂无数字」 section. Layer 1 is the
// conclusion, layer 2 the same sentences as before, layer 3 the same 5-column
// 统计明细. Pure display: estimator, v2 fields (plus two additive ones read
// straight off the last point: current_used_pct / resets_at), schema, store.js,
// collect.js and the four golden headlines are untouched.
// v0.9.5 (SPEC ed64035): 视觉样式更新——明细网格、合计行、主数字字体与卡片留白。
// 纯样式层：不改任何数字、口径、数据结构或采集逻辑；界面文字与徽章逐字不变。
// v0.9.4 (SPEC 4bbe76b, v0.9.3 收尾): display + gates + packaging only, on an
// already-live B-class install (dataSince/epoch/interval untouched).
// ① 合计行 now states the window→month factor from the report's multiplier
//    field (e.g. 「（= 7 天额度 × 5）」) — never hardcoded, no banned jargon.
// ② the four dead negative controls (NC-C1/glossary/empty-table/visibility)
//    are rebuilt on CURRENT anchors; a missing anchor now exits 2 instead of
//    silently running the untampered copy (real red, see out/nc-0.9.4).
// ③ 12 dead top-level functions (+6 transitively orphaned helpers/maps) are
//    DELETED from render.js; scan-forbidden.mjs now also scans source literals
//    so a buried function with banned words cannot be silently reattached.
// ④ package root is back to `package/` (bun pm pack default).
// ⑤ docs/INSTALL.md + docs/RISKS.md updated to the 0.9.x UI (统计明细, no
//    technical audit, 65s cadence, epoch semantics).
// Estimator (v1/v2), store.js / collect.js (byte-identical to 0.8.1), schema
// /7, lastServedAt zero-ref, the four golden headlines and first-screen
// conclusion + badge are all untouched. Pure收尾; golden rtol 0.
// v0.9.3 (SPEC 3b0c393, A-19 ⑬⑭⑮ + P2): P0 white-screen fix — the duplicated
// top-level `export function renderCreditsSection` (0.9.1 copy-paste) is
// DELETED; Bun tolerated it (last wins) but V8 SyntaxError white-screened the
// whole page. Added module-semantics gates: tools/check-syntax.sh (node --check
// on every src/*.js + page/*.js), tools/browser-check.sh (real Chromium loads
// page/ui.html's module chain and renders), tests/top_level_dup.test.js.
// ⑬ 明细表 is 5 columns (no non-additive 本段折算); 合计 self-checkable.
// ⑭ 「另有 N 段数据不完整」 N = outside_log + no_tokens + no_reading only;
//    v1 cards now show it too; structural no-number cards (amount_window /
//    no_quota_card) no longer promise 「攒够就能出数」.
// P2-③ ⓘ「数据更新到」 reads data_freshness.data_through, not collected_at.
// Pure display + gates: estimator, schema /7, store.js / collect.js, the four
// golden headlines and 首屏结论 + 样本少、仅参考 badge are untouched.
// v0.9.2 (SPEC dfae54f, A-19 ⑪⑫): 「关于这份数据」 ⓘ (first-screen, NOT
// data-layer=3) is trimmed to four plain sentences (数据更新到 / 从什么时候
// 开始记录 / 多久读一次 / 这是估算); the ISO-timestamp concatenation bug and
// the whole technical-audit wall (完整性/offset/账本行数/可估/覆盖区间/…)
// are gone. Empty-state cards render NO table header/合计, just one line
// 「还没有明细，攒够就能出数」; and the accumulating card's four same-meaning
// notices collapse to one 积累中 badge. Pure display layer: estimator, schema
// /7, store.js/collect.js and the four golden headlines are untouched.
// v0.9.1 (SPEC 10b36fe, A-19 ⑨⑩): the WHOLE UI — not just the v2 card — is
// now 「统计明细」. A-19 ⑨ extends the 0.9.0 v2 table to the v1 cards a reader
// actually sees in a fresh epoch: same 6-column per-interval table + 合计行;
// the 术语 fold and every technical row / reason-code dump / raw JSON dump are
// gone from the PAGE (report JSON keeps them); the layer-3 title is uniformly
// 「统计明细」; ⓘ / banner / no-number lines use plain words so the whole page
// has ZERO hits from the A-19 ⑨(f) banned-word list. `samples少、仅参考` and the
// one plain 「另有 N 段数据不完整，未计入」 line stay (A-19 ⑩). Estimator,
// schema (/7), store.js / collect.js, lastServedAt zero-reference and the four
// golden headlines are untouched — display layer only.
//
// SPEC_COMMIT is the docs baseline this build implements (D-33: version ↔ SPEC
// ↔ code must be readable without a changelog). It is copied into the golden
// provenance by tools/golden.sh --update; version_pair.test.js asserts the two
// agree. Pin it to the docs commit, never to a plugin commit.
export const SPEC_COMMIT = 'public-export';
// v0.9.0 (SPEC 167a89c, A-19/D-64): the v2 card's layer-3 fold becomes a
// 「统计明细」 table (time / duration / 额度变化 / model / token / 本段折算)
// with a 合计 row, plus one plain-Chinese 「另有 N 段数据不完整，未计入」 line.
// Every cell is precomputed by the estimator's additive `intervals_detail`
// field — the renderer does no secondary calculation; >20 segments show the
// latest 20 with a total note. All mechanism text, source terms, reason codes
// and statistics are gone from the UI (they still ride in report JSON).
// First two layers and the golden estimator are byte-for-byte unchanged.
//
// v0.8.5 (SPEC 403da9f, A-17⑤): the v2 `dropped` summary is now visible in
// EVERY no-number state, not only `status==='ok'`. 0.8.4 hung `v2DroppedHtml()`
// off `renderV2Card`, which reaches the page only when a v2 number exists; the
// gap guard's own scenario (all intervals dropped -> `not_estimable`,
// `dropped.sampling_gap=N`) showed a blank 「too_few_intervals」 card with no
// cause — silent exactly when the user most needs it. Fix (Option A): the
// no-number card's layer-3 `<details data-layer="3">` fold now also prints the
// matching v2 account's dropped counters (and case (c) v1-has-number likewise).
// A-14 kept: layers 1/2 stay conclusion-only. Estimator, schema, store.js /
// collect.js, lastServedAt zero-reference and the four golden headlines are
// all untouched; two new real negative controls in tools/nc.
// v0.8.4 (SPEC cccac34): visibility + test-only follow-up to 0.8.3; NOT ONE
// line of estimation logic changed. ① `dropped.sampling_gap` (and the other
// v2 dropped counters) now have Chinese notes in REASONS_ZH and are printed
// in the v2 card's layer-3 fold — A-17's only-P1 guard had been silently
// dropping priced intervals with no page-visible cause (C-6/C-8). A-14 kept:
// layers 1/2 stay conclusion-only. ② tests added that tell "drop only the
// gap-spanning interval" from "drop everything once any gap exists", and pin
// the (p0.at, p1.at] pairing boundary; two new real negative controls in
// tools/nc. ③ comment SPEC pins refreshed to cccac34; the estimator's
// in-memory `gap_before` is documented as distinct from collect.js's
// pagination counter of the same name. v1, tokens_total, multipliers, schema,
// lastServedAt zero-reference, store.js/collect.js and the four golden
// headlines are all untouched.
// v0.8.2 (SPEC cccac34): QA F-5 correction — the residual error is OUR sampling
// gap, not a large same-value run. ① A-17 hard guard: consecutive live at_us
// further apart than 3 × interval_seconds (default 195 s) marks `gap_before`
// PURELY IN MEMORY (no collector, snapshot, column or schema change); any
// interval spanning a gap is dropped whole and counted as `dropped.sampling_gap`.
// ② the 「样本少、仅参考」 badge now triggers on span_MAX_seconds > 21600, not
// the median (a single 6 h gap is diluted by a healthy median). ③ additive
// `accounts[].long_span_intervals` (>6 h interval count); `same_value_run_max`
// stays but its layer-3 text is now a neutral statement with no freshness
// judgement. A-17 algorithm body, v1, A-14/15/16, lastServedAt zero-reference,
// tokens_total, multipliers and the four golden headlines are all untouched.
// v0.8.1 (SPEC d2755df): review/QA follow-ups, algorithm unchanged. C1 —
// the v2 card's cadence phrase now reads report.v2.interval_seconds instead of
// a typed-in 65 s (an operator may set sustainedInterval=120/1800). A-17⑥ —
// span_median_seconds > 21600 (>6 h) now forces the 「样本少、仅参考」 badge.
// New additive field report.v2.accounts[].same_value_run_max = longest run of
// consecutive live samples with the same left (exposes a vendor not refreshing;
// a tidy span does not prove Δ's real duration). Layer-3 only. No schema change,
// no v1 / tokens_total / multiplier / golden-headline change; lastServedAt stays
// zero-reference. Dead-code in v2Intervals (unreachable delta===0, unused
// no_reading) documented, not removed — behavior identical.
// v0.8.0 (SPEC 1b2678d, FINAL user ruling 2026-12-09): A-17 / D-62 — 65 s
// sampling + transition-point pairing. Interval boundaries are the LOCAL sample
// time `at_us`; `lastServedAt` is NOT used anywhere (the earlier served_us idea
// was abandoned by the user). `v2Intervals` pairs only consecutive transition
// points (left changed); mixed-model / reset-crossing / Δ<=0 segments are
// dropped; the cumulative method ΣT/ΣΔ × multiplier is unchanged. Honesty
// fields (interval count, span median/max) land in report.v2 per account. v1,
// tokens_total (D-24), multipliers, the four golden headlines, A-16 credits and
// A-15 history-skip are untouched.
// v0.7.3 (SPEC 8b15dc3): review P2 hardening — N-1 the estimator HARD-checks
// `unit === 'credits'` (or the legacy null-unit+limit shape) before pricing;
// other units are counted in `skipped.other_unit` and never priced ("token/积分"
// can no longer come out of a `bytes` window). The collector also refuses to
// store non-credit units. N-2: >1 `aside=false` main window on one pin now emits
// a `credit_main_window_ambiguous` warn diagnostic (report.diagnostics + layer 3),
// turning the silent duplicate-pricing default into an observable one. Real
// negative controls (tamper source, run tests, raw RED) added in tests/v073.test.js.
// No A-16 口径/schema/golden/first-screen change; v1/v2 untouched; schema stays /7.
// v0.7.2 (SPEC cdc0bb4): P2 — price ONLY the `aside=false` main credits window
// (side windows are skipped and counted in `skipped.aside`; an aside-only pin
// gets a Chinese reason). `aside` is carried from windows_json through the
// credit_samples table into the estimator. P3-1 — cycle() now surfaces
// `summary.credits`. P3-2 — collect.js's credits gate is restored to the
// original `unit !== null || limit !== null` skip set, closing the 0.7.1 hole
// where a non-credits unit with no limit became a percentage sample. Plus two
// QA items: the layer-3 fold summary no longer contains 「换算」 (it reads
// 「技术审计」) and provenance now records `spec_commit`. Pure additions/fixes:
// the estimator gate, schema (/7), golden numbers and four headlines are
// untouched; v1/v2 are unchanged.
// v0.7.1 is a display-only fix on v0.7.0's layer-3 credit wording (SPEC
// ec1228c unchanged, no logic/algorithm/schema/golden change): the billing
// basis clause no longer appears twice in the folded credit note, the month
// equivalent reads 「月总额 <limit> 积分 × 换算率」 instead of splicing the raw
// window name (`Total credits`) into the sentence, and the audit caveat stays
// once. tests/credits.test.js now asserts these by fragment, not full string.
// v0.7.0 is A-16 / ADR D-61 (SPEC ec1228c): credit-equivalent token estimation.
// The collector no longer skips credits/amount windows; their ABSOLUTE used
// amount goes to a new `credit_samples` side table (never quota_samples), and
// a new pure module `credits.js` prices single-model intervals on in+out only
// (≥3 samples, CV≤0.3) as `report.credits`. This is a PURE ADDITION: v1/v2
// numbers, the golden and the four headlines are untouched; only the store-
// backed schema moves /6→/7 for the new block. PROTO_VERSION stays 0.4.3.1.
// v0.6.0 is A-15 / ADR D-60 (SPEC 70f4c4a): the collector no longer pulls
// vendor history in a data epoch. `Collector.cycle()` skips collectHistory()
// whenever `dataSinceUs` is set (the production path always is), so no
// /magpie/quotas/history request is sent and no vendor_history row is
// written; `summary.history` is 0 with `history_skipped:'epoch'`. D-57
// already prices only source=live, so v2 numbers are unchanged. No-
// epoch callers (golden / snapshot conversion / reference fixtures) keep
// the old pull. Zero estimator change: PROTO_VERSION, schema, report.v2
// fields, golden numbers and the four headlines are all untouched.
// v0.5.9 is A-14 / ADR D-59 #6 (the 0.5.8 screenshot review): display-only,
// like 0.5.8, but completing it. 0.5.8 simplified only the numbered v2 card;
// the no-number cards (积累中 / 不可估 / 没有额度窗口 / 按 credits) still put
// the gate mechanism on their first screen (「1 个有效区间且占用大于 0 就出数」
// 「不拿旧数据顶」「占用还不是正数」). Now a card with no number prints ONE
// short conclusion on layers 1/2 (「还在积累，暂时给不出数字」/「没有额度窗口」/
// 「按量额度，不适用」/「快照未对账，暂时没有数字」) and the full gate sentence,
// the epoch start and the unestimable reasons moved into the layer-3 fold
// (`gate-why`). The 「样本少、仅参考」 badge stays (honesty floor, not mechanism).
// `tests/d59_guard.test.js` now renders all three card types — 有数字 / 积累中 /
// 不可估 — in one fixture, scans the open layers of each for the full mechanism
// word list (including the D-59 #6 additions), and carries D-38 negative
// controls for both the numbered and the no-number wording. Zero estimator
// change: PROTO_VERSION, schema, report.v2 fields, the golden numbers and the
// four headlines are all untouched — render markup + strings only.
// v0.5.8 is A-14 / D-59: a display-only pass. Layers 1/2 of the v2 card now
// carry the conclusion only (account · model · number · 「样本少、仅参考」);
// the formula, source counts, interval count, ΣΔ, the account×model table and
// the sample note moved into the layer-3 fold. The top banner is the four-part
// 「数据截至 X · 出数 N 个账号 · 直读中 · 今日 N 次」 and counts accounts that
// actually publish a number (v1 or v2), so it can no longer say 「都还不能估」
// above a card that has one (B-15). Zero estimator change: PROTO_VERSION,
// schema, report.v2 fields, the golden numbers and the four headlines are all
// untouched — this is CSS + render markup only.
// v0.5.6 is D-55 / review R-055-01, plus the two QA items (Q-1 / Q-2) that kept
// 0.5.5 from passing acceptance. The retention contract becomes one table, and
// the implementation has no second dialect.
//
//   * `horizon_applied` is `max(horizon_wanted, epoch)` — the boundary pruning
//     *would* use — and `clamped` says whether the epoch lifted it. 0.5.5 clamped
//     it down with `min`, which is what the review could not square with either
//     half of the documentation.
//   * `pruning_disabled` is a field now: true exactly when an epoch is in force
//     (D-54 keeps the era too), and the delete is gated on it. `removed` is 0 in
//     all three states by construction, not because an interval happened to be
//     empty. Without an epoch the same call still deletes and reports the real
//     count, so the guard is a switch and not a removed rule.
//
// Zero estimator change: PROTO_VERSION stays 0.4.3.1, the store schema is
// untouched, the four headline numbers do not move and the golden baseline
// passes at rtol 0.
//
// QA Q-1 (D-52 #1, the half 0.5.5 left open): `applyEpochGate` rewrote
// `snapshot_incomplete` into `epoch_certificate_pending` in a local variable and
// wrote it back only on the accumulating path, so two structurally refused cards
// said 「不可估 · 快照没有对账」 beside eight that said 「积累中」. The rewrite is
// written back before the eligibility branch now, and a pending certificate makes
// the whole batch provisional, so era-youth codes (`primary_window_unusable`,
// `history_gap`, `coverage_short`) cannot refuse an account while the certificate
// that would say so is not there yet. Card-decidable reasons (`no_quota_card`,
// `amount_window`, `sliding_window`) still refuse.
//
// QA Q-2 (C-6): the interruption alert printed `collection.last_error` verbatim —
// `partial: server_error after 1 pages; resumes at offset 1` — so real reason
// codes reached layer 2. The alert says it in Chinese now, the raw line lives in
// the ⓘ fold (layer 3), and `tests/c6_layers.test.js` gained the variant plus a
// negative control that puts the code back.
//
// Neither touches the estimator: PROTO_VERSION 0.4.3.1, no schema change, golden
// untouched.
// v0.5.5 closes the two release blockers the 0.5.4 review found (docs D-53):
//
//   * R-054-01: retention's delete boundary could cross the data epoch once the
//     certified window slid 45 days past it, so pre-epoch history was deleted by
//     the clock alone. `pruneBounds` clamps the horizon to the epoch and the SQL
//     carries the same lower bound; `retention` echoes horizon_wanted /
//     horizon_applied / lower_bound / clamped and the real removed count.
//   * R-054-02: `pagination_unverified` was printed on the first layer when the
//     coverage was short. The sentence is Chinese now, the code keeps its note in
//     the diagnostics fold, and `tests/c6_layers.test.js` scans layers 1/2 for
//     bare codes in seven degraded states instead of trusting a phrase list.
//
// Neither touches the estimator: PROTO_VERSION stays 0.4.3.1 and the golden
// comparison is unchanged.
//
// v0.5.4 fixed the two defects the real host exposed on 0.5.3 — the wording and
// the offline preview, not the estimator:
//
//   * F-1: the epoch meter counted every account, so `report.epoch` published
//     28 intervals / 5.53 points / `ready: true` from `vendor-a/acc-1` — the account
//     with no month window, whose own card says 「不可估」. The first line said
//     「都还不能估 · … 已累计 5.5 点 / 每账号需 3 点」. The aggregate now counts only
//     the accounts that can *structurally* hold a month number (`accounts`), names
//     how many are waiting (`accounts_accumulating`) and how many never will be
//     (`accounts_refused`), and `accounts_ready` / `ready` are the number of
//     accounts that actually hold one — the same expression as
//     `counts.accounts_estimable`, so the two cannot disagree.
//   * F-2: `tools/preview.mjs` read `collected_at` / `counts.rows` /
//     `counts.accounts` from `report.meta` only; a `/summary`-shaped body
//     previewed as 「采样时刻 —，? 行，0 个账号」. Both shapes are read now, and a
//     fact that is really missing says 未知 instead of `?` or a fabricated 0.
//
// Still zero estimator change: `PROTO_VERSION` stays 0.4.3.1, schema `/4` for
// the converter and `/5` for the store-backed report, and the golden baseline
// passes untouched at rtol 0 (the changed fields live outside `estimate()`).
// v0.5.3 fixes the four defects the real host exposed on 0.5.2 — the plugin
// surface, the store's books and the page, not the estimator:
//
//   * B-1: the certified window is asked for in whole minutes, so a window that
//     starts at the epoch begins up to 59 s before it. The rows in that sliver
//     are in the gateway's `total_reported` and outside the era filter; 0.5.2 had
//     no term for them, so `reconciled` was false on every cycle and the page
//     suppressed every number. The window now claims the minute it actually
//     asked for and the equation names the set-aside rows
//     (`excluded_before_epoch`).
//   * B-2: magpie's usage log lags ~24 min, so "read up to now" can never be
//     reached; that was a hard failure, hence a run of `ok=0` cycles that wrote
//     nothing. A short tail is now recorded (`window.tail_short`) and kept.
//   * B-3: `epoch.sum_tokens` counts the valid intervals, not the era; it says
//     so (`sum_tokens_basis`) and the store's own total is published beside it
//     (`era_tokens_total`).
//   * B-4: 0.4.6's retention (`window start - 24 h`) plus 0.5.2's epoch-anchored
//     window deleted the pre-epoch history. The prune can no longer cross the
//     epoch, and every attempt is recorded (`usage.prune`, `/health.retention`).
//
// Still zero estimator change: `PROTO_VERSION` stays 0.4.3.1, schema `/4` for
// the converter and `/5` for the store-backed report, and the golden baseline
// passes untouched at rtol 0 (the new report fields live outside `estimate()`).
// v0.5.2 is D-49 / SPEC A-11: **the data epoch**. The user's ruling was "do not
// estimate from stale history — start counting at what 0.5.1 saw after it went
// live", so the store keeps every row (marked `epoch = 0`) and every estimate is
// computed from rows at or after `dataSince` (`2026-12-07T01:42:21Z` unless an
// operator moves it). Below the readiness gate (3 valid intervals **and** 3
// percentage points) the number is withheld and the account says
// `accumulating` — never `0`, never the old era's figure. The store-backed
// report gains the `epoch` block and moves to schema `/5`; the estimator itself
// (and therefore the golden baseline) is untouched: `PROTO_VERSION` stays
// 0.4.3.1 and the four headline numbers are bit-identical at `rtol 0`.
// v0.5.1 is D-47: the sustained cadence is **60 s**, because magpie's own cache
// floor is 60 s (`internal/provider/subscription_usage.go:444` answers a
// `kept=0` read from its cache while `time.Since(c.at) < time.Minute`). 0.5.0
// asked for 10 s, which on the real gateway was six requests for one cached
// answer — 8,640/day instead of 1,440. The interval is clamped up to the floor
// (never refused) and `/health.runtime.sampling` says both the value in force
// and `interval_clamped_from`. Still zero estimator change: schema `/4`,
// `PROTO_VERSION` 0.4.3.1, golden numbers untouched, `rtol 0`.
// v0.5.0 is D-46: sustained live — the operator may ask for a vendor read every
// 10 s instead of magpie's cache, with the sample source derived from the
// request (`live` vs `poll`), a 429/5xx backoff that marks `degraded` instead of
// writing a sample, and a skipped-and-counted boundary when a reading is slow.
// Still zero estimator change: schema `/4`, `PROTO_VERSION` 0.4.3.1, golden
// re-recorded only for the plugin version (same numbers, `rtol 0`).
// v0.4.7 is D-44: the incremental pull finally is incremental on a gateway that
// keeps receiving traffic (the watermark is the previous cycle's *certified*
// window end, not "the newest row" and not "does the store hold the whole window
// yet"), the pull's time budget belongs to the cycle instead of to the process
// (0.4.6 armed one deadline at start-up, so every pull after five minutes of
// uptime died with `budget_exceeded`), and consecutive failures back off
// exponentially instead of stopping collection for good. Still zero estimator
// change: schema `/4`, `PROTO_VERSION` 0.4.3.1, golden untouched.
// v0.4.6 is a collection-and-sampling release, not an estimator change (D-41,
// D-42). Nothing downstream of a snapshot moved: schema stays `/4`,
// `PROTO_VERSION` stays 0.4.3.1, the golden baseline is untouched and the four
// headline numbers are bit-identical. What changed is how the rows get *into*
// the store (an incremental, resumable, page-adaptive window assembly instead of
// a full 45-day re-read every cycle) and when the sampler asks the vendors (10s
// inside a burst window, cache outside it).
// v0.4.5 was a semantics fix: D-39 #1 makes every switch refuse a value and
// D-39 #2 puts the version pair where it can be read.
// v0.4.5 is a semantics fix, not an estimator change: D-39 #1 makes every switch
// refuse a value (`collect --dry-run 5` was a real run in 0.4.4, five requests
// and a snapshot in the database, for an operator watching a preview), D-39 #2
// puts the version pair where it can be read (`/health.tool_version` was
// always `null`; `golden/provenance.json` named only the proto). No number
// moved, the schema is still `/4`, and `PROTO_VERSION` is unchanged — the
// reference implementation did not move.
// v0.4.4 is the first version whose two numbers differ, on purpose: that plugin
// release carries D-37 (arguments and options are structure-guarded) and the
// proto patch `0.4.3.1` (D-36 #3: `period_source` closes to
// `vendor_echoed | null`) without changing a single estimate. `PROTO_VERSION`
// names the reference implementation the golden baseline was recorded from, so
// it moves exactly once — with the pin in `tools/golden.sh`.
export const PROTO_VERSION = '0.4.3.1';
export const SCHEMA = 'magpie-quota.snapshot/1';
// D-22: a renamed or withdrawn field moves the schema. `/3` lists the old names
// in `meta.deprecated_fields` instead of letting them vanish quietly — `/2` ->
// `/3` is D-24 (`tokens_all` became `tokens_total`: it counted reasoning twice).
export const REPORT_SCHEMA = 'magpie-quota.report/4';

/**
 * The schema of a report **built from this plugin's store** (v0.5.2, D-49).
 *
 * `/5` adds, and changes, exactly one thing: the `epoch` block
 * (`epoch{start, age_seconds, intervals, points, sum_tokens, ready}` at the top
 * level and `monthly[].epoch` per account) plus the new `accumulating` status.
 *
 * Two schema numbers on purpose. `REPORT_SCHEMA` is what `estimate()` writes,
 * and it is the shape the Python reference produces from one snapshot — the
 * golden comparison (SPEC B-7, `rtol 0`) compares that shape bit for bit, and
 * the reference has no idea what this operator's epoch is. `REPORT_SCHEMA_EPOCH`
 * is the shape of the service's `/report`, which knows the store, the epoch and
 * the wall clock. Reporting `/5` from the pure converter would claim a block it
 * cannot fill; reporting `/4` from the service would hide one it does.
 */
export const REPORT_SCHEMA_EPOCH = 'magpie-quota.report/5';

/**
 * v0.5.7 (D-57): the report gains `report.v2`, the v2 small-interval estimate
 * (30-min live reads, mixed segments dropped, cumulative method, one interval
 * to publish, per account × model). The v1 shape under `monthly`/`models` is
 * untouched — `report/5` therefore stays and `/6` names the additive field.
 * `estimate()` itself is still schema `/4` and bit-identical to the Python
 * reference (the golden compares that shape), so this number belongs to the
 * store-backed report only, never to the pure converter.
 */
export const REPORT_SCHEMA_V2 = 'magpie-quota.report/6';

/**
 * v0.7.0 (A-16 / D-61): the report gains an additive `credits` block — credit-
 * equivalent token rates per account × model, computed from the new
 * `credit_samples` side table. `monthly`/`models`/`v2` and the golden converter
 * are untouched; `/7` names the additive block on the store-backed report only.
 */
export const REPORT_SCHEMA_CREDITS = 'magpie-quota.report/7';
