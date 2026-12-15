# ADR-0001：订阅额度估算规范 v0（旁路只读原型）

- 状态：已定（2026-12-06，基于用户口径确认）
- 适用：第一阶段「旁路只读原型」，不改 magpie 源码、不装插件
- 依据事实：见同目录 `FACTS-magpie-quota.md`

## 1. 用户确认的口径（不可再问）

1. 交付形态：**先做旁路只读原型**，口径跑通后再决定是否做成 magpie 插件。
2. 估算式：**实际 token 消耗 ÷ 额度消耗比例 = 总额度**（`T / f`）。
3. 时间归一到「月」：
   - 账号有 Month 窗口 → 直接用 Month 窗口的估算。
   - 只有 7 天窗口 → 月额度 = 单窗口额度 × 5。
   - 只有 5 小时窗口 → 月额度 = 单窗口额度 × 144。
   - 归一倍数进配置（`windowPerMonth`），并同时输出「日历归一」对照值（7d → 30/7 ≈ 4.286，5h → 144 恰好等于 30 天）。
4. 允许只读轮询 <gateway-host> 的真实接口做 fixture；**必须脱敏落盘**（账号标识、key、用户昵称全部替换）。

## 2. 关键修正（架构判断，必须写进实现与界面）

用户的口径在**账户级**成立，但有两个物理限制不能在实现里假装没有：

- **百分比是整数粒度、且采样稀疏**（实例 history 点约 4 分钟一个，`used` 为整数百分比）。所以**单次对话测不出额度比例变化**，`T/f` 只能在**同一窗口内聚合**后才可信。任何"每个对话算一次总量"的做法都是虚假精度。
- **同一订阅账号的所有模型共用一个百分比窗口**（vendor-d/vendor-a/vendor-b 均如此）。因此**模型级总额度不是独立观测量，只能是派生份额**：
  - 账户月额度（估算）× 该模型在该窗口的 token 占比；
  - 输出必须带 `basis: "share"`，界面文案必须写「按本窗口消耗结构折算的等量份额，非独立额度」；
  - 模型倍率（如 highspeed 2x）作为可选权重，v0 默认 `weight = 1.0`，倍率表未确认前不启用（启用后权重参与占比计算，需在报告中显式列出所用权重）。

## 3. 数据契约

### 3.1 输入（只读 GET，需 gateway key）
- `/v1/magpie/accounts` → 账号清单
- `/v1/magpie/quotas` → 当前各账号窗口 used/remaining/limit/unit/resetsAt/holds
- `/v1/magpie/quotas/history` → 窗口时间序列 `{name, points:[{at,left,start,resetsAt}]}`
- `/v1/magpie/usage/requests` → 逐请求行 `{t, provider, providerAccount, model, in, out, cache_read, cache_write, reasoning, status, agent, rid}`

### 3.2 实体标识
- 账号 = `pin`（`provider/id`），全链路唯一键。
- 窗口 = `(pin, windowName)`，窗口实例 = `(pin, windowName, startAt)`。
- 模型 = `model` 原始字符串（含 `vendor-d/...` 前缀）。

### 3.3 计算字段（两套，永不合并不改名）
- `tokens_io = in + out`
- `tokens_all = in + out + cache_read + cache_write + reasoning`
- 每个聚合结果同时给两套，报告里标明用哪套做 `T`（默认 `tokens_io`，`tokens_all` 作为敏感性对照）。

## 4. 估算算法（v0）

对每个 `(pin, windowInstance)`：
1. 取窗口起点 `start`（优先 history 的 `start`；无则 `resetsAt - 窗口时长`；再无则取 now 起的可用历史）。
2. `T` = 该账号在 `[start, now]` 内、`status` 为成功的请求的 token 聚合（失败/取消不计，计数单列）。
3. `f` = 该窗口的已用比例（`used/100`）；若 history 有更高精度信息则用 `1 - left/100` 的窗口内首末差。
4. 门禁（同时满足才给点估计）：
   - `f ≥ 0.05`（低于此，±0.5% 的量化误差会让估算偏差超过 ±10%）；
   - 窗口内成功 `calls ≥ 20`；
   - 窗口起点可确定、且历史覆盖到起点（否则标记 `history_gap`）。
5. 点估计：`whole = T / f`；区间：`whole_low = T / (f + 0.005)`，`whole_high = T / max(f - 0.005, 0.0001)`。
6. 门禁不满足：输出 `whole = null` + 原因码（`f_below_floor` / `too_few_calls` / `history_gap` / `not_read_since_reset` / `window_failed`），**绝不外推、绝不当 0**。

## 5. 月归一与交叉校验

- 主口径：优先 Month 窗口的 `whole`。
- 回退：7d `whole × 5`，5h `whole × 144`（配置化），并输出 `calendar_equiv`。
- 交叉校验：同账号多个窗口各自换算成月额度后，两两差异 > 30% 打 `conflict` 标记并展示两个数字与依据窗口，不擅自平均。
- 账号级月额度若只有部分窗口可估，报告写明"仅基于 X 窗口"。

## 6. 模型级输出（份额）

- 每个可估账号：`model_share_tokens = account_month_quota × (model_tokens_in_window / account_tokens_in_window)`。
- 不可估账号：模型只给已消耗 token 与占比，不给额度。
- 占比分母必须与 `T` 同口径、同窗口、同账号。

## 7. 输出结构（JSON 顶层，CLI 文本同源）

`meta`（采集时间、接口版本、行数、口径开关）、`accounts[]`（pin、脱敏 label、kind、plan）、`windows[]`（pin、name、start、resetsAt、used_pct、tokens、calls、whole/lows/high、status、reason、source）、`monthly[]`（pin、quota_month、basis_window、calendar_equiv、conflict）、`models[]`（pin、model、tokens、share_pct、monthly_share、weight、basis）、`diagnostics[]`。

## 8. 非目标

- 不做真实模型调用；不改 magpie；不做 UI 页面；不推断无数据供应商；不把估算写成"确定额度"。

## 10. 口径决定（2026-12-06，原型 v0 实跑后追认）

- **D-1 对外唯一「月额度」token 口径 = `tokens_io = in + out`**。依据：① 与实例 magpie 核心 `holds.tokens` 同源，独立交叉校验 `vendor-e/acc-3` 用 `T/f` 得 20,564,523 vs magpie 自算 20,595,145，差 −0.15%；② `cache_read` 在实测中达 10.4B，与 `tokens_io` 相差 23.6 倍，并入会把「可用 token」夸大一个量级，属于伪精度。`cache_read / cache_write / reasoning` 单列展示，不进总额度公式。
- **D-2 计入规则**：只计 `status` 成功且能归属到该窗口区间的行；同一 `rid` 重复行去重；失败/取消/重试单列计数，不静默拼接。
- **D-3 credits 窗口（`amount_window`）**：展示供应商声明的额度与已用量（如 3000 credits），不折算 token；原因码保留，不猜换算率。
- **D-4 窗口起点缺失**：允许 `resetsAt − 30d` 推断 Month 起点，但必须带 `start_inferred = true`，该窗口估算降级为「低可信」，不得作为主口径首选。
- **D-5 v0.1 待办（不阻塞本轮口径确认）**：magpie `dryRuns`（credits 付款行）剔除、`SamePlanAccounts` 合并、`vendor-e` 原生模型级 token 线作为份额法真值校验、多样本稳健估计。

## 11. 口径裁决（2026-12-06，评审 S5 后）

- **D-6 换算类月额度一律标记**：`7d×5` / `5h×144` 得出的月额度必须带 `normalisation_assumed`；同账号已有反例（Month 与 7d×5 差 2.5–3.2×）时升为 warning，并在同一屏写明「按节奏换算，不是供应商声明的月额度」。
- **D-7 冲突与推算不得用确定口吻**：`conflict=true` 或 `normalisation_assumed` 的账号，主数字改为区间 + 「口径存疑」标签，点估计降级为参考值，禁止用 ±0.5% 这种窄区间包装。

## 9. 待验证（进评审/测试清单）

- `usage/requests` 是否能按时间范围回溯到窗口起点（period 参数边界）。
- 失败/重试/取消请求在 rows 里的 status 分布，以及在窗口 `used` 中的计入方式（magpie 核心 `dryRuns` 剔除逻辑需对照）。
- 整数百分比 + 4 分钟采样下，区间端点是否与实际重跑一致（QA 用同一快照重算校验）。
