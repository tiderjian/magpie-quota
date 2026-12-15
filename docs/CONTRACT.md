# 报告契约 · `magpie-quota.report/7`

> **规范性产物**：`plugin/golden/report-python.json`（Python 参考实现生成，JS 必须与之逐位一致，`rtol 0`）。
> 本文件只写"不许变的东西"和"改了要怎么处置"。字段逐项定义以那份 golden 为准。

## 1. 顶层结构

```
{
  meta:      { report_schema, snapshot_schema, tool_version, tokens_basis, alt_tokens_basis,
               basis_note, collected_at, deprecated_fields, config, counts, coverage, request, source }
  accounts:  [ { pin, provider, kind, on, plan, label_alias } ]            # 账号清单
  windows:   [ … ]   # 每个账号的每条额度窗口（Month / 7 days / 5 hours / Credits …）
  monthly:   [ … ]   # 每个账号的月额度结论（核心产出）
  models:    [ … ]   # 模型级份额与派生额度
  diagnostics: [ … ]
  epoch:     { start, age_seconds, intervals, points, sum_tokens, sum_tokens_basis, era_rows,
               era_tokens_total, era_tokens_io, accounts, accounts_accumulating, accounts_refused,
               accounts_ready, ready }   # v0.5.4：accounts 只数 ok/accumulating；ready=accounts_ready>0
             # A-11/D-49：数据纪元。只描述「纪元内」的累计量；ready=intervals>=3 且 points>=3
}
```

## 1.1 schema 加法登记（逐版纯加法）

| 版本 | 起于 | 新增块 | 语义 |
|---|---|---|---|
| `/4` | 0.4.x | — | Python 参考转换器的当前版本 |
| `/5` | 0.5.2 | `epoch` | 数据纪元（A-11/D-49）：只描述纪元内累计量 |
| `/6` | 0.5.7 | `v2` | 小区间估算（A-13/D-57）：`accounts[].{pin,window,multiplier,intervals,sum_delta,sum_tokens,quota_month,low_sample,models[],sources,dropped}` |
| `/6` 补充 | 0.8.2 | `v2.dropped` | 整段丢弃计数键（均纯加法）：`mixed_model`、`zero_delta`、`negative_delta`、`crossed_reset`、`no_tokens`、`no_reading`、**`sampling_gap`**（采样断档，>3×interval；0.8.2 起） |
| `/7` | 0.7.1（0.7.2 补 `skipped` 与 status 枚举） | `credits` | 积分等效 token（A-16/D-61）：`{pin,model,status,tokens_per_credit,min,max,samples,cv,limit,quota_month_tokens,window,since,note,skipped}`。`skipped` 键：`aside`、`other_unit`（`no_amount` 计入 `dropped`，不在此）。`status` ∈ `ok`/`accumulating`/`low_sample`/`no_main_window`。只对 `aside=false` 主 credits 窗口定价，口径 `in+out`（cache 不计费），门槛 ≥3 样本且 CV（总体标准差÷n）≤0.3。块内新增字段**不升版**，属纯加法。歧义时 `quota_month_tokens` 为 null、entry 带 `ambiguous`；`credit_main_window_ambiguous` 计入 `report.diagnostics[]` |

| v2 估算字段（加法，不改 schema 号） | 0.8.0 | `report.v2.accounts[]` 增 `transition_points`（跃迁点数）、`span_median_seconds`（区间跨度中位数，秒）、`span_max_seconds`（最大跨度，秒，无区间为 null）、`same_value_run_max`（同一 left 连续采样点数最大值，中性指标）、`long_span_intervals`（跨度 >21600 秒的区间数） | A-17⑥ 诚实性要求；均为纯加法，0.7.x 消费方可忽略 |

**铁律**：新增块只能是加法；任何改名/撤字段必须登记到 `meta.deprecated_fields` 且旧名继续输出。

## 2. 口径字段（D-24）

| 字段 | 值 | 说明 |
|---|---|---|
| `meta.tokens_basis` | `tokens_total` | 主口径 = `in + out + cache_read + cache_write` |
| `meta.alt_tokens_basis` | `tokens_io` | 副口径 = `in + out`，必须同时输出 |
| `meta.basis_note` | 文本 | 写明"含缓存、不含 reasoning"及 ×5 换算依据 |
| `windows[].tokens_total` / `whole_total*` | 数值 | 主口径 |
| `windows[].tokens_io` / `whole_io*` | 数值 | 副口径，旧值不得漂移 |
| `monthly[].alt_basis` | 对象 | 副口径独立跑一遍的结果（`quota_month/low/high/status/reasons`） |

**不得**把 `reasoning` 计入任何 total（它是 `out` 的子集）。

### 2.1 `monthly[].basis_mix`（B-9）

`quota_month` 的分子由什么组成，与 `quota_month` 同一批次（同一窗口、同一份当前实例的样本）：

```
basis_mix: { in, out, cache_read, cache_write, total, cache_read_share }
```

- 四个分项都是整数 token，`total = in + out + cache_read + cache_write`（即 `tokens_total`，D-24），
  **不含** `reasoning`。
- `cache_read_share = cache_read / total`，保留 6 位小数；`total` 为 0 或缺失时是 `null`，**不是 0**
  （没有样本与"没有缓存"是两件事）。
- 只有发布了数字（`status == "ok"` 且取到了 `source_window`）的账号才有这个块；其余为 `null`。
- 实测 `vendor-d/acc-1` 是 0.957496：这是"含缓存的月额度"，不是"能产出多少新内容"，
  面板第 2 层必须把这一句写出来。

### 2.2 `request.period_echoed` / `request.period_source`（A-3、D-32 #5）

`period` 回显不是"核对过就丢"的证据：offset 拉动在每一页都比对回显（不等即抛
`period_not_honoured`，不进快照），现在把**被核对的那个字符串**写进快照，并随
`meta.request`（快照 `request` 块的原样透传）进报告：

| 字段 | 值 |
|---|---|
| 快照 → 报告 `meta.request.period_echoed` | 网关回显的 `period` 字符串；没有回显可核对时为 `null` |
| 快照 → 报告 `meta.request.period_source` | `vendor_echoed`（回显来自网关：offset 页，或 keyset 探测）/ `null`（这次拉动没有向网关问过 `period`） |

- 默认路径（`pagination: "offset"`）**必然**是 `period_source = "vendor_echoed"`，
  `period_echoed == request.period`；`null` 只出现在"没问过 period"的 keyset 拉动。
- 位置：**快照**里是 `snapshot.request.{period_echoed,period_source}`，报告里透传在
  `meta.request` 下（`report.monthly[]` 不带这两个键）。
- v0.4.2 之前的快照没有这两个键（`request` 是快照原样透传），报告里也就没有；
  `golden/report-python.json` 用的那份 fixture 正是这种老快照，所以 golden 里看不到它们，
  这是**输入的历史形态**，不是"永远为 null 的字段"。字段级证据见
  `plugin/tests/period_echo.test.js`。


### 2.x v0.5.3 加法登记（schema 仍 `/5`，无改名、无撤字段）

D-50 修复带来的**纯加法**字段，先评审登记如下：

- `request.excluded_before_epoch`、`request.rows_in_window`
- `request.window.{rows_used_in_era, excluded_before_epoch, edge_before_epoch_seconds, from_unaligned_us, tail_short{gap_seconds, lag_seconds, asked_to, log_end, store_held_to, suspicious}}`
- `epoch.{sum_tokens_basis, era_rows, era_tokens_total, era_tokens_io, era_tokens_basis}`；`monthly[].epoch.sum_tokens_basis`
- `/health.retention`；诊断码 `epoch_rows_excluded`（info 级，**不得抑制数字**）
- **对账等式**（评审按此核）：`rows_kept + excluded_before_epoch (+ deduped) == total_reported`；证书窗口起点必须 `floorMinute(epoch)`。

## 3. 改名与废弃

所有改名登记在 `meta.deprecated_fields`（键 = 旧名，值 = 新名 + 理由）。当前含：

- `tokens_all` → `tokens_total`（D-24）
- `tokens_non_success_all` → `tokens_non_success_total`
- `whole_all{,_low,_high}` → `whole_total{,_low,_high}`
- `attribution.tokens_io_by_pin_source` → `tokens_total_by_pin_source`
- `models[].tokens_all` → `models[].tokens_total`
- `models[].monthly_interval` → `models[].monthly_share`
- `models[].cross_check` → `models[].four_way`
- `config.tokens_basis=tokens_all` → `tokens_total`
- diagnostics 码：`interval_conflict`/`account_interval_conflict` → `consistency_conflict`；`model_cross_check_conflict` → `model_four_way_conflict`
- `monthly[].calendar_equiv_value` → `calendar_equiv_mult`（它是个乘数：7 天基准 ×30/7，不是"值"；v0.4.1）
- `monthly[].sensitivity.band_low` / `band_high` / `ratio` → 撤掉，改由
  `sensitivity.ratio_median`（三档点估计的比）与 `sensitivity.ratio_extremes`（锚点位置极值比）
  回答两个问题（D-30，v0.4.1）。发布带 `quota_month_low/high` 不再并进敏感性。

v0.4.2（D-32）**只做加法**，不新增改名：`sensitivity` 增加 `span_days` / `anchors_total` /
`instance_age_seconds`，每档增加 `skipped_insufficient`；`request` 增加 `period_echoed` /
`period_source` 的实际取值。schema 仍是 `/4`，`deprecated_fields` 不变。

**规则**：旧字段要么还在（副口径），要么在 `deprecated_fields` 里有记录。**不许悄悄消失。**

## 4. 不变量（评审可直接断言）

1. `report_schema == "magpie-quota.report/7"`（v0.7.1 起）。**逐版均为纯加法、无改名无撤字段**：`/4`→`/5` 增 `epoch` 块；`/5`→`/6` 增 `v2` 块；`/6`→`/7` 增 `credits` 块。Python 参考转换器仍为 `/4`，不随插件递增。
2. `meta.tokens_basis == "tokens_total"`，`meta.alt_tokens_basis == "tokens_io"`。
3. JS 生成的报告与 `golden/report-python.json` **逐位相同**（`rtol 0`）。
4. 每个 `monthly[]`：`quota_month == null` ⟺ `status == "not_estimable"`；`status != "not_estimable"` 时 `quota_month_low ≤ quota_month ≤ quota_month_high`。
5. 模型级份额和 ≤ 1.005（D-16）；`pure_interval_withdrawn` 的项不带数字。
6. `windows[].tokens_io` 与 v0.2.5 基线逐位一致（口径切换不影响副口径）。
7. 任何 `reasons[]` 里的码都能在面板第 3 层找到中文注释。
8. `quota_month_low/high` 只由统计带（区间分位带 ∪ 边界带）决定，**不含**
   `sensitivity` 的任何数（D-30）；`band_excludes_point` 时带宽到包住点为止。
9. `sensitivity` 的锚点必须闭合（D-32 #2）：三档共用同一个锚点集
   （当前实例每个区间的右端 + 读数时刻），顶层 `anchors_total` 是这个集合的大小，
   **每一档**都要满足
   `n + skipped_insufficient + crossed_resets == anchors_total`。
   某档 `quota_month == null` 时 `reason` 说明是哪个桶把它清空的：
   `crosses_reset`（跨重置，B-10）/ `insufficient_samples`（该桶以前没有计数器，P2-1）/
   `crosses_reset_and_insufficient`（两种都有）/ `no_valid_anchors`（锚点集为空）。
   档位受窗口长度约束（D-32 #1）：`span_days` ⊆ {1, 7, 14} 且每档天数 ≤ 该窗口长度
   （`Month` 30d → 1/7/14；`7 days` → 1/7；`5 hours` → 整个 `sensitivity` 为 `null`，
   不为空壳）；`windows[].days` 必须与 `span_days` 逐项一致。
   `ratio_median` 与 `ratio_extremes` 在有效档 < 2 时**都为 `null`**（D-36 #1：只有一档时「方法差异」这个量不存在，不是估不出来）；消费方按 `null` 处理，不得用其它档或整条历史线代替
   或任何一档的带宽当"方法差异"（D-31.1）；`cv`/`grade` 只影响徽章。
10. B-11 / D-32 #3：`monthly[]` 的带两两相交时，页面出现「带重叠，不可排序」，且不给排序。
    互不相交时列表按 `quota_month` 降序；带重叠的账号归同一组：组按组内最大点估计定位，
    组内保持 pin 字典序，组内每张卡与列表上方都要出现「带重叠，不可排序」。
11. `sensitivity.grade` 只描述方法差异（`ok/wide/very_wide/unknown`），**不是**发布徽章（D-32 #4）：
    徽章由 `reference_only`（实例稳定性、边界带、口径冲突、敏感性宽带… 全部判据合成）决定；
    `grade == "ok"` 不得让卡片显示「可信」，`grade == "wide"` 也只通过 `applySensitivity`
    加 `method_sensitivity_*` 理由后才影响徽章。
    有效档 < 2 时（`ratio_median == null`）`grade` 只描述**那一档自身**的离散：
    面板必须写「只有一档有数字 … 不构成窗口长度之间的比较」，
    不得写「换窗口长度的分歧在阈值内」（那句话在有比较时才成立，D-31.1）。
12. `sensitivity.instance_age_seconds` 是读数时刻与当前实例起点之差（秒，整数）；当前实例比某档短时，
    那一档在每一处锚点都 `crosses_reset` —— 这是结构性现象（7 天窗口的 7 天档在实例未走满时），
    报告必须让读者能把它与"数据碰巧跨了一次重置"区分开。

## 5. HTTP 面（插件服务）

| 路径 | 说明 |
|---|---|
| `GET /health` | `{ok, plugin, version, port, requested_port, port_fallback, port_auto, data_dir, db_bytes, gateway{origin,version}}` |
| `GET /` | 页面（相对路径引用资源） |
| `GET /summary` | 首屏所需摘要（含四数） |
| `GET /report` | 完整报告（§1 结构） |
| `GET /app.js` `/src/*.js` `/page/*` | 静态资源，全部相对路径 |

所有响应必须带 `Access-Control-Allow-Origin: null` 与 `Vary: origin`（沙箱 iframe 的 origin 是 `null`），并带 CSP 与 `frame-ancestors`（含 `wails:`）。只读，无写接口。
