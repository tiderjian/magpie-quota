# magpie-quota

> **从 GitHub 安装**：`magpie plugin add github:tiderjian/magpie-quota`（仓库根目录就是插件包；
> 也可以 `git clone` 后 `magpie plugin add ./magpie-quota`）。装完 `magpie plugin on magpie-quota`，
> 侧栏 Plugins 组出现「订阅额度」。需求与口径见 [`docs/SPEC.md`](docs/SPEC.md)、
> [`docs/ADR-0002-interval-estimator.md`](docs/ADR-0002-interval-estimator.md)、[`docs/INSTALL.md`](docs/INSTALL.md)。
> 仓库不含真实数据：`fixture/snapshot.json` 与 `golden/report-python.json` 都是**合成**的。


把 Magpie 网关已经给出的「额度边界 + 使用流水」换算成**订阅额度的 token 量**
（账户 × 窗口 × 模型），带区间和不确定性说明。是 Python 参考实现
（mqproto v0.4.3.1，不在本仓库；估算器输出 schema `magpie-quota.report/4`）的 JS 移植 +
采集器 + 本地只读服务 + 一个页面。服务侧的 `/report` 是 `magpie-quota.report/5`（多一个
`epoch` 块，见下面「数据纪元」）：`/4` 只描述纯估算器的输出，`/5` 描述"这份库 + 这个时钟 +
这个纪元"算出来的报告。

不是：不是额度查询 API 的替代品（网关不给「总额度」，只给已用百分比和重置点），
不是计费系统，不改 magpie 源码，不消耗任何 token（只发只读 GET）。

## 数字从哪来

```
网关 GET /magpie/usage/requests  ──┐
网关 GET /magpie/quotas          ──┤→ SQLite（原始值 + 来源 + 采集时间）
网关 GET /magpie/quotas/history  ──┘        ↓ 纯函数 estimate()
                                    report（点估计 + 区间 + 依据 + 理由码）
                                            ↓
                                  本地只读 HTTP API /summary /accounts /models /intervals
                                            ↓
                                  页面（账户 × 窗口 × 模型，区间带，理由中文）
```

- 主方法：**额度边界区间**（ADR-0002）。每次额度百分比跨过一个边界，就多一次
  已知的 Δtokens/Δ%，由此反推整个窗口的 token 量，再按 `window_per_month` 折月。
- `T/f`（已用 token ÷ 已用百分比）只作**同源一致性说明**（consistency），不当独立证据。
- 独立检查是 **stability**（D-14）：同一批数据前半段速率 vs 后半段速率，超过
  20% 记为 `rate_unstable`，该账户降级为「参考值」（reference_only）。
- 滑动的 5 小时窗口（resetsAt 恒等于 now+5h）不产生实例区间，也**不折算成月额度**
  （`five_hour_window_excluded`，D-13）。是否滑动由读数自己判定（D-19）：逐对相邻点、
  容差 = max(5s, 1%·窗口长度) 且上限取观测漂移的一半、≥80% 点对满足。采样器与估算器
  用同一条规则，否则导出会被盖错标记。
- 读数**逆着消耗方向动**（上调，或单边跌幅大到不可能是消耗且 token 复核不通过）记为
  `cap_changed`（D-20）：哪条线、什么时候、多少 token 未计入、多少 flat 结转被丢弃，
  报告与页面都写清楚；未计入的 token 不进分母，也不跨刻度结转。
- `confidence=conflict` 已拆成 `confidence_kind`（这个数字是怎么来的）与
  `conflict_sources`（哪些报警标记了它：stability / consistency / declared_windows /
  cap_changed）；`consistency` 冲突现在出 `consistency_conflict` 报警（D-21）。

## 数据纪元：只算 0.5.1 上线之后的数据（v0.5.2，A-11/D-49）

纪元是一个**时间戳**：`2026-12-07T01:42:21Z`（0.5.1 在真机上装好、打开持续直读的那一刻），
选项名 `dataSince`。它不是"最近 N 天"的滑动窗——滑动窗每次重启都往前爬，会把正在攒的数据丢掉。

三条规矩，按用户在乎的顺序：

1. **旧数不许顶新数**：纪元没攒够时，账号写「积累中」+ 进度，`quota_month` 是 `null`——
   不是 `0`，不是 7 天窗口折月，也不是纪元之前的那份估计。
2. **拒绝是可查的**：`report.epoch` 与每个账号的 `monthly[].epoch` 给出
   `{start, age_seconds, intervals, points, sum_tokens, ready}`，聚合块还带
   `accounts`（**这个进度条代表几个账号**）/ `accounts_accumulating`（还在等数据）/
   `accounts_refused`（结构上给不出月额度，如没有百分比窗口）/ `accounts_ready`
   （手里真有月额度的账号数，与 `counts.accounts_estimable` 同一个表达式）——
   "为什么没有数"是一个字段，不是猜。v0.5.4 起聚合**只数能出月额度的账号**，
   所以不会出现「聚合说够了、账号说不出」的组合。
3. **坏值按错误退出**：`dataSince` 不是带 `Z` 的 ISO-8601 UTC 就 exit 3（D-39），
   不回落内置默认——悄悄换回默认等于把两个纪元的数据混在一起还不说。

门槛（两样都够才出数）：

| 条件 | 值 | 为什么 |
| --- | --- | --- |
| 有效区间段 | **≥ 3** | 少于 3 段看不出速率是否稳定 |
| 占用累计 | **≥ 3 个百分点** | 1 个点的序列分不出 1.4 和 1.5（供应商自己就是整数舍入） |

实现位置：`src/epoch.js`（解析/过滤/门槛，纯函数）、`src/store.js`（`epoch` 列 + 回填 +
按纪元收口的查询 + `epochStore` 审计）、`src/snapshot.js`（额度卡过滤 + `request.epoch`
计数：`rows_in_store` / `rows_in_era` / `rows_used` …）、`src/collect.js`（窗口从纪元开始）、
`src/reportbuild.js`（过滤 → 估算 → 门槛 → schema `/5`）、`src/render.js` + `src/humanize.js`
（「积累中」与第一行的纪元句）。

**为什么在快照上过滤，而不是教会估算器认纪元**：估算器是 Python 参考实现逐位对齐的移植
（B-7，金标 rtol 0）。纪元是这个库、这个运维者的属性，不是估算方法的属性；在入口处过滤，
下游（敏感性、实例序列、稳定性、`flat_tokens_carried`）就天然只含纪元内的数据，
而不是靠十几处分支各记得一次。

**拉取也要收口**：采集器把请求窗口的起点夹到纪元（`eraStart`），**并且按 `period` 自己的刻度对齐**
（v0.5.3，B-1）。`period` 是**整分**精度且没有偏移：窗口起点是 `01:42:21Z` 时，网关实际从
`01:42:00Z` 开始数，那 21 秒里的两三行就在 `total_reported` 里、却不在纪元里。0.5.2 没给这
差别留字段，于是 `rows_in_store == total_reported` 永远差 2–3 行：**每轮都红，而且窗口起点
永远停在纪元，永远不自愈**。0.5.3 的等式把这件事显式计账：

```
rows_kept（纪元内、估算用的） + excluded_before_epoch（早于纪元、网关数过的） (+ rows_deduped) == total_reported
```

`excluded_before_epoch` 同时出现在 `request`、`request.window` 和 `report.diagnostics`
（`epoch_rows_excluded`，`info` 级），页面 ⓘ 里写成一句人话。**对账失败不允许再以
「抑制所有数字」收场**：只有真的对不上（不是纪元边界那几行）才拒绝整份快照。

### 0.5.3 修掉的四个真机缺陷（<gateway-host> 上暴露）

| # | 症状 | 根因 | 修法 |
| --- | --- | --- | --- |
| B-1 | 页面红条「快照没有对账」，全站数字被抑制；`window.reconciled=false` 每轮不变 | 窗口起点是纪元 `:21s`，`period` 是整分 `:00`，那几行只在网关的计数里 | 窗口起点按 `period` 整分对齐 + `excluded_before_epoch` 进等式（`src/collect.js`、`src/store.js#windowRowCounts`、`src/snapshot.js`、`src/estimate.js`） |
| B-2 | `runs` 连续 `ok=0`：`range_not_reached`；采集断断续续、行没入库 | magpie 的 usage 日志天然滞后 ~24 分钟，`asked up to now` 永远到不了 | 短尾降级为事实：写 `window.tail_short`（`gap_seconds` / `lag_seconds`），行照常入库、窗口照常认证，新鲜度给 `lagging`。仍保留两个硬拒绝：日志给回比库里更旧的行（`answered_before_the_store`，写错时区的签名）、空库上短尾 > 1 小时（无法证明是滞后）——**两者都先写行再拒**，不再掉数据 |
| B-3 | `epoch.sum_tokens=583,857`，库里 `sum(in+out+cache_read+cache_write)=108,941,801`，差 186 倍 | `sum_tokens` 数的是**有效区间覆盖的行**，不是整个纪元 | 字段名不动，加 `sum_tokens_basis='valid_intervals'`；同时给库口径 `era_tokens_total` / `era_tokens_io` / `era_rows` / `era_tokens_basis='all_rows_in_store'`（`src/store.js#eraTokenTotals`、`src/epoch.js`） |
| B-4 | 纪元前 45 天 108,373 行只剩 8,781 行（正好 24 小时） | 0.4.6 的保留策略 `pruneRows(窗口起点 - 24h)`；0.5.2 把窗口起点钉在纪元后，它变成「只留纪元前 24 小时」 | `pruneRows(horizon, {keepBeforeUs})`：**有纪元时一行不删**（0.5.6 / D-55 起 `pruneBounds` 给出 `horizon_applied=max(horizon, 纪元)` 作记账值，真正挡住删除的是 `pruning_disabled=true`）；每次保留尝试写 `usage.prune`（`lower_bound` / `horizon_wanted` / `horizon_applied` / `clamped` / `pruning_disabled` / `removed` / `kept_before_epoch` / `rule`），`/health.retention` 可查（`src/store.js`、`src/collect.js`） |

### 0.5.6 把保留策略的口径钉成一张表（D-55 / 评审 R-055-01）

0.5.5 的 R-054-01 不是数据安全问题（`removed` 一直是 0），而是**契约口径与实现打架**：文档写过「`horizon_applied` 恒等于纪元」，实现是 `min(wanted, 纪元)`。0.5.6 只做一件事：把口径钉成唯一一张表，实现照表写，不留第二套说法。

| 字段 | 契约 |
| --- | --- |
| `lower_bound` | 恒等于纪元；无纪元时 `null` |
| `horizon_wanted` | `认证窗口起点 − 24h`，原样回显 |
| `horizon_applied` | **`max(horizon_wanted, 纪元)`**；无纪元时 `= wanted` |
| `clamped` | **`horizon_applied != horizon_wanted`**（纪元有没有把地平线抬起来）；无纪元恒 `false` |
| `pruning_disabled` | **有纪元恒 `true`**（D-54：纪元内也不裁剪）；无纪元 `false` |
| `removed` | **有纪元恒 `0`**；无纪元等于真实删除行数 |

三态各有用例（`tests/epoch_boundary.test.js` 的 `D-55`）：`wanted < 纪元` → `applied=纪元, clamped=true`；`wanted == 纪元` → `applied=纪元, clamped=false`；`wanted > 纪元` → `applied=wanted, clamped=false`。三态都是 `pruning_disabled=true`、`removed=0`，而且都有「如果裁剪开着本来会被删掉」的行放在那里作证。第四条用例是无纪元：`pruning_disabled=false`、`removed=7`（真实删除行数）——证明这条规则是被**开关挡住**，不是被换成一个永远不删的函数。

`horizon_applied` 从此是**记账值**（“如果允许裁剪会切在哪”），不是删除边界：将来 D-54 #3 的条件成立、开纪内裁剪时，只把 `pruning_disabled` 翻成 `false`，`[纪元, horizon_applied)` 立刻变成活的区间，其余字段语义不变。

负控（D-38）：把 `max` 改回 `min` 后跑同一份用例，5 条变红（三态里 `wanted < 纪元` 与 `wanted > 纪元` 两条、R-054-01 的两条），`wanted == 纪元` 仍绿——这正是「中间那行两种算法都会通过」的说明。原始输出留在交付回执里，代码已还原。

不碰估算器：`PROTO_VERSION` 仍是 0.4.3.1，库结构不变，四个 headline 逐位不变，`sh tools/golden.sh` 仍 `GOLDEN PASS (rtol 0)`。`retention.rule` 的句子跟着改成「有纪元时完全不裁剪」。

同版一并修掉 QA 对 0.5.5 验收不通过的两项（都是存量分支）：

| # | 症状 | 根因 | 修法 |
| --- | --- | --- | --- |
| Q-1 | 过渡态 10 张卡里有 2 张写「不可估 · 快照没有对账 · `snapshot_incomplete`」，与同页 8 张「积累中 · 纪元证书待更新」并存（D-52 #1 只关了一半） | `applyEpochGate` 把 `snapshot_incomplete` 改写进**局部变量**，写回 `entry.reasons` 只发生在「可积累」分支（`src/epoch.js`），结构上被拒的账号在 `continue` 处跳过了写回 | 改写移到资格分支**之前**写回；另外「空批才能宽容」扩成「批本身未认证即宽容」（`emptyBatch \|\| certificatePreEpoch`），所以 `primary_window_unusable` / `history_gap` / `coverage_short` 这类**纪元年少**造成的码在证书 pending 时不许拒绝账号；卡片自己就能定的（`no_quota_card` / `amount_window` / `sliding_window`）照旧拒绝。用例：`tests/epoch.test.js` 两条 + `tests/c6_layers.test.js` 的十卡变体（第 1/2 层无「快照没有对账」、无 `snapshot_incomplete`） |
| Q-2 | 采集中断时第 2 层告警原样印 `collection.last_error`，真实原文 `partial: server_error after 1 pages; resumes at offset 1` 里的 `server_error` 直达第 2 层；0.5.5 新增的扫描变体不覆盖这条路径 | `src/render.js` 的告警写 `esc(collection.last_error)` | 第 2 层只说中文（「上次采集只完成了一部分，已从中断处续读」/「上次采集没有成功」），原文进 ⓘ 折叠（第 3 层）；扫描变体 + 负控各一条 |
### 0.5.5 修掉的两项发布阻断（D-53 / 评审 R-054-01、R-054-02）

| # | 症状 | 根因 | 修法 |
| --- | --- | --- | --- |
| R-054-01 | 纪元生效约 46 天后，保留清理会把纪元前历史删掉（评审复现 `before_epoch: 1 → 0`） | 0.5.3 的守卫只拒绝「地平线 ≤ 纪元」，而地平线是「认证窗口起点 − 24h」、窗口 45 天——第 46 天起它自己就跑到纪元后面去了，而删除谓词 `t_us < horizon` 没有下界 | 0.5.5 先用 `pruneBounds()` 做唯一定义（`applied = min(wanted, 纪元)` + SQL 带下界）；**0.5.6 起按 D-55 改成 `applied = max(wanted, 纪元)` 记账 + `pruning_disabled=true` 整体关掉删除动作**，三态（<、=、>）都 `removed=0`；无纪元时仍按 0.4.6 规则删除并回显真实行数（`src/store.js`、`src/collect.js`、`tests/epoch_boundary.test.js`） |
| R-054-02 | `coverage_short=true` 时第一层直接印 `pagination_unverified` | C-6 一直没有「扫描式守卫」，只靠逐条文案用例，漏一条就漏一条 | 文案改中文（「日志没有覆盖到窗口起点，数字会偏小」），码留在诊断折叠区并带中文注释；新增 `tests/c6_layers.test.js`：七种降级状态 × 剥标签后的 `\b[a-z]{2,}(_[a-z0-9]+)+\b` 扫描，白名单只有 `kept=0`、厂商模型名、账号 pin 三类并写明理由。扫描顺带找到第二处漏码（未知直读失败原因），一并改成「读取失败（原因写在技术细节里）」（`src/render.js`、`src/humanize.js`） |

顺带：`D-52 #1` 过渡态只说一种话（证书待更新时第一层不再同时说「快照没有对账」，`snapshot_incomplete` 只留在技术细节）；`B-14` 等待纪元的卡不再挂灰色「不可估」徽章；`B-13` 错字「已攪」→「已攒」。

不碰估算器：`PROTO_VERSION` 仍是 0.4.3.1，`sh tools/golden.sh` 仍 `GOLDEN PASS (rtol 0)`。

### 0.5.4 修掉的两个「数字与句子对不上」的缺陷（F-1 / F-2）

| # | 症状 | 根因 | 修法 |
| --- | --- | --- | --- |
| F-1 | 第一行同时说「都还不能估」和「合计已累计 5.5 点 / 每账号需 3 点」，`epoch.ready=true` 而 `counts.accounts_estimable=0` | 聚合块把**每个**账号的区间对都算进去：那 28 段 / 5.53 点来自 `vendor-a/acc-1`——一个没有月份窗口、自己卡上写着「不可估」的账号 | 聚合只数**结构上能出月额度**的账号（`ok` / `accumulating`），被结构性拒绝的记 `accounts_refused`；`accounts_ready` 与 `counts.accounts_estimable` 用同一个表达式（「手里有月额度的账号数」），`ready` = 至少一个账号有数；第一行改成「已累计 0 点 / 需 3 点（4 个账号在积累）」，去掉会读成求和的「合计」（`src/epoch.js`、`src/humanize.js`、`src/render.js`） |
| F-2 | `bun tools/preview.mjs` 生成的页面写「采样时刻 —，? 行，0 个账号」 | 头部只从 `report.meta` 取 `collected_at` / `counts.rows` / `counts.accounts`；`/summary` 形状的报告把这些放在顶层 | 两种形状都读；真的取不到就写「未知」「行数未知」「账号数未知」——不再出现 `?`，也不把「没人记过行数」写成 0（`tools/preview.mjs`） |

两条都不碰估算器：`PROTO_VERSION` 仍是 0.4.3.1，schema 仍是 `/4`（转换器）/ `/5`（服务端），
`sh tools/golden.sh` 仍 `GOLDEN PASS (rtol 0)`。

## 面板：一屏只回答一个问题

用户的原话是「无用信息太多，对用户不友好」，后来是「还是太丑了，重新审视下，要重用户体验，
视觉审美角度去优化」（v1.1.0 / A-22 / D-67）。现在面板按「结论 → 为什么 → 统计明细」三层组织：

| 位置 | 默认 | 内容 |
| --- | --- | --- |
| 页头 | 展开 | 唯一一个 `<h1>订阅额度</h1>` + 一句副标题（「本地只读记录里推算的月可用量 · 估算值，不是精确额度」），右上角 ⓘ「关于这份数据」与标题同行（四句大白话：数据更新到 / 从什么时候开始记录 / 多久读一次 / 这是估算） |
| KPI 条 | 展开 | 三格 `stats`：**出数账号**（4 / 共 10 个账号）、**数据截至**（10:30 / 3 天前）、**更新状态**（只读 / 每 900 秒读一次）。一格只放一个短值，不再把整句中文塞进 `stat-value` |
| 有数字卡 | 收起 | 左：首字母色块 + pin + 徽章 + 「订阅额度 · 30 天窗口 · model」；右：**推算月额度**大字（32px tabular-nums）+ 区间带（12px）；卡底**使用进度条**：`本窗口已用 98.0% · 重置于 12月12日`，颜色分档（<80% 主色 / 80–94% 警告 / ≥95% 错误，类名是完整字面量）。层 1 只有这些，没有长句 |
| 层 2「为什么」 | 收起 | 打开卡片才出现。顶部是原来层 1 那句结论（逐字保留），下面 2 列小事实卡：用量（`本月已用 5.33B，占用了 98.0%`）、窗口（`用的是 30 天窗口` / `月总额度 = 7 天额度 × 5（…）`）、对账（`区间法与整窗法：5.44B vs 5.44B（一致）`）、可靠性 |
| 层 3「统计明细」 | 收起 | 4 格**汇总格**（区间段数 / 额度变化合计 / Token 合计 / 推算月额度 + 倍数说明），已经不是挤压的合计次表；下面 5 列明细表（时间 / 时长 / 额度变化 / 模型 / Token 消耗，`overflow-x-auto` + `min-w-[620px]`，小屏横向滚表格本身、不 `break-all` 砍时间），再下面账号×模型表（份额带迷你进度条） |
| 暂无数字 | 展开 | 结构性没有月额度的账号（按量额度 / 没有额度窗口）不再各占一张卡：一个「暂无数字 · N 个账号」列表，每行 `pin · 类型 · 徽章`，类型字段本身就是原因（不重复第二遍），没有折叠、没有假箭头 |

三条不变的规矩：

- **一个都没删**：所有字段、码、依据仍在层 3；不可估账号的两条原因句仍在列表脚注里交代。
- **第 1、2 层不出现任何原因码**（正则断言）；码只出现在 JSON 与 ⓘ 的原始行里。
- **没有数字不是 0**：不可估写「不可估」，积累中写「积累中」，上一期另起一行小字交代；
  进度条只在报告里有 `used_pct` / `current_used_pct` 时渲染，真 0% 才画 0%，未知什么都不画。

390px 下 KPI 单列堆叠、卡片身份与数值块上下排、明细表在自己的框里横向滚动；页面级不横向
溢出（`bun tools/ui-shot-v110-cdp.mjs` 用 CDP 把视口真正设成 390 再量 `scrollWidth`）。
配色沿用 magpie 注入的 `--magpie-*`：DaisyUI 4 的 `--p`/`--b1` 存的是 oklch **分量**，
塞 hex 进去等于无效颜色（进度条填充曾因此隐形），所以桥接走 DaisyUI 自己的 `--fallback-*` 钩子
（`page/tailwind.in.css`）。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/fetch.js` | 只读拉取：keyset 变更流优先，回退 offset 分页并自证范围；超时、有限重试、429 退避 |
| `src/collect.js` | 一轮采集：账户 / 额度卡片 / 历史 / 流水，水位线增量，去重，幂等，错误分条记录；`period` 按**网关时区**格式化（T1：不知道时区就拒绝，不按 UTC 猜） |
| `src/store.js` | SQLite（`bun:sqlite`）；原始字段 + `pin_source` + `start_source` + 采集时间；目录 0700 / 文件 0600 |
| `src/snapshot.js` | 把库里的原始事实装配成估算器吃的 snapshot（Python 的 `build_snapshot`） |
| `src/estimate.js` | 估算器（Python `estimate.py` 的逐行移植；纯函数，无 IO） |
| `src/intervals.js` | 边界区间切分（`intervals.py`）：实例、滑动窗口、长边、丢弃原因、stability |
| `src/config.js` | 0.2.5 的全部常量（`f_floor`、`quantum`、门限、`month_excluded_windows`、D-19/D-20 容差）+ `RUNTIME_DEFAULTS`（生产默认的采集/限流节奏） |
| `src/report.js` | 人读文本报告（`--text`） |
| `src/render.js` | 纯渲染：报告 → HTML（页面、自测与离线预览共用，无 IO）。四层：顶栏一行 → 账号卡（三列 + 一句话）→ 点开后的「为什么」四句 → 折叠的「技术细节」 |
| `src/humanize.js` | 码 → 人话：徽章映射（可信/参考/不可估）、窗口中文名、卡底句子、第 2 层四行。第 1、2 层不出现任何原因码 |
| `src/service.js` | 只读 HTTP：`/`、`/ui.html`、`/app.js`、`/src/*.js`、`/health`、`/summary`、`/report`、`/accounts`、`/models`、`/intervals`；GET-only、Host 校验、`no-store`；CSP 显式列源（沙箱文档是不透明源，`'self'` 不够）+ 允许 magpie 窗口（`wails:`、`http://wails.localhost`）作父帧；所有响应带 `access-control-allow-origin: null` |
| `src/sampler.js` | 闲时 ≥15 分钟（缓存读）+ burst **默认关闭**（`RUNTIME_DEFAULTS.quota.burst_enabled` 是**被读取的开关**，`--burst` / `--no-burst` 三态覆盖）；`live_by_default` 也是被读取的键（`live` 的默认值），`--live` 显式覆盖；每账号 120 请求/时、超限退避并记录；live 真读供应商 ≥10 分钟一次；默认 dry-run；`isSliding()` 与估算器同规则 |
| `src/port.js` | 端口：默认 3497（不再是 3477）、`portIsFree` 探测、占用者是谁、**被占时那一句带修法的话**、`portAuto` 的显式换端口 |
| `src/unavailable.js` | 服务不可达 / 换了端口时页面上那段人话（纯字符串，浏览器与测试共用，无 import） |
| `src/plugin.js` | 插件入口：解析 base、读 key（仅运行时）、loopback 免 key、默认端口 3497；端口被占时**退避重试**（1s→60s）而不是永久放弃 |
| `src/host.mjs` | `main`：被 magpie 的 Bun host 加载（`startPlugin`） |
| `src/cli.mjs` | 独立运行：`collect` / `serve` / `sample` / `estimate` |
| `page/index.html` | magpie 页面的入口（`magpie.page.file`）：沙箱里只做跳转 |
| `page/ui.html`、`page/ui.js`、`page/style.css` | 真正的面板（由插件自己的服务提供） |
| `golden/report-python.json` `golden/provenance.json` | 基线：Python v0.2.4 的报告 + 生成它用的提交/镜像/sha256/headline（由 `--update` 写入） |
| `data/caveats.json` | 评审标注（哪些数字现在不能拿去比较），带日期与来源 |
| `tests/` | 234 个用例：互验、时间（含 T1 的时区格式化）、估算、采集（含 +08:00 网关）、采样、存储/服务、渲染与面板信息架构（状态→徽章、默认收起、不可估不出空表、第 1/2 层禁原因码的正则断言、窄屏堆叠）、D-19/D-20、schema `/2`、端口（被占/占用者/退避重试/默认值三方一致）、投递形态（禁根绝对路径 + 反代形态真 HTTP 复现 + 三个必需响应头）、D-27/B-9（三档窗口敏感性、带取并集、CV 门槛与徽章、口径构成）、A-3（默认 offset、auto 探 `period` 回显与 `total`、keyset 仅显式）、C-11（逐路径 CSP）、A-6（两个开关真的被读） |
| `tools/golden.sh` | 双实现互验：Python + docker 里的 bun，`compare_json.py --rtol 0` |
| `tools/evidence.mjs` | 真库取证：起服务、抓 API 响应、落渲染 HTML |
| `tools/preview.mjs` | 离线预览：把一份真实报告烘成单文件 HTML（面板 + 三种状态示例），无网络、无脚本 |
| `tools/fixture.sh` | 按 sha256 从基线提交取出 snapshot 到 `fixture/` |
| `tools/delivery.sh` | 两种投递形态的取证：magpie web 反代形态与桌面直连形态各取文档/模块图/CSP，并落 `out/delivery/` 的不可达与换端口页面 |

## 跑起来（本机没有 node/bun，用 docker）

```sh
cd /mnt/www/magpie-quota                        # docker 挂这一层，路径才和插件里写的一致

# 自测（346 用例）
sh plugin/tools/fixture.sh    # 第一次：按 sha256 从基线提交取出 snapshot（23 MB，git-ignored）
docker run --rm -v "$PWD":/w -w /w/plugin oven/bun:1 bun test

# 双实现互验（Python v0.2.4 + bun，同一个 fixture，逐字段 rtol 0）
sh plugin/tools/golden.sh

# 独立服务（loopback 无需 key；只读；默认只绑 127.0.0.1）
docker run --rm -p 3497:3497 -v "$PWD":/w -w /w/plugin oven/bun:1 \
  bun src/cli.mjs serve --db /w/plugin/out/db --host 0.0.0.0 --port 3497
curl -s http://127.0.0.1:3497/summary | head

# 两种投递形态的取证（反代形态 + 直连形态，落 out/delivery/）
sh plugin/tools/delivery.sh

# 离线预览（把 out/report.json 烘成单文件 HTML，离线可开；不装也能先看）
docker run --rm -v "$PWD":/w -w /w/plugin oven/bun:1 \
  bun tools/preview.mjs --report out/report.json --out out/preview --tz 480

# 一轮真实采集（key 只挂只读，不打印）
docker run --rm -v "$PWD":/w -v /root/.pi/agent/magpie.key:/key:ro -w /w/plugin oven/bun:1 \
  bun src/cli.mjs collect --base http://<gateway>/v1 --key-file /key --db /w/plugin/out/live-db

# 采样（默认 dry-run：只打印预算和请求计划，不发请求、不写库；burst 默认关闭）
# 想吃多个采样周期用 --duration；--dry-run 不接受取值（`--dry-run 5` 会被拒，exit 3）
docker run --rm -v "$PWD":/w -w /w/plugin oven/bun:1 \
  bun src/cli.mjs sample --duration 60
```

装进 magpie、页面怎么显示、怎么回滚：见 [`docs/INSTALL.md`](docs/INSTALL.md)。
未验证项、JS 与 Python 的差异、哪些数字能信：见 [`docs/RISKS.md`](docs/RISKS.md)。

## 双实现互验（当前结果）

基线是**生成出来的**，不是手写的：`tools/golden.sh` 把 Python 参考实现的某个提交用
`git archive` 导出，在 `python:3.12-slim` 里现场生成 expected JSON，再和 JS 输出做
深度比较（`rtol 0`）。`--update` 才会把它记成基线（`golden/report-python.json` +
`golden/provenance.json`：提交号、镜像、snapshot sha256、报告 sha256、四个 headline
数字）。测试读的是 provenance，**四个数字不在测试源码里**——Python 出了修正只换
提交重跑，不改 JS 去凑（做法见 `golden/README.md`）。

**这份公开导出里的金标来自合成快照**：`fixture/snapshot.json`
是把真实快照脱敏、按比例缩放后重新生成的（pins 改成 `vendor-a..e` 一类别名，每行的
token 字段 ×1.37 取整，额度百分比不变，所有时间戳整体平移一段固定偏移；没有真实账号名、
主机名和用量）。`golden/report-python.json` 与四个 headline 数字都是用这份合成快照重算
出来的，不是线上数字。`tools/fixture.sh` / `tools/golden.sh` 仍然按 git 提交取快照并跑
Python 与 bun 两条实现——**要用它得自己准备快照和参考实现**（这条流水线不随仓库分发，
脚本保留不动）。

同一份 `fixture/snapshot.json`
（sha256 `c2df31d3…a0a5`，3,227 条历史采样，83,082 条流水），基线 `public-export` / v0.4.3.1：

```
== compare (rtol 0)
IDENTICAL: no structural or numeric difference (rtol 0)
GOLDEN PASS: the JS port reproduces the Python report exactly
```

| 账户 | 月额度点估计（`tokens_total`） | 区间 | 主窗口 | 理由 |
| --- | --- | --- | --- | --- |
| vendor-a/acc-1 | 977,428,979.298595 | 418,680,215.617716 .. 1,173,501,395.348838 | 7 days | normalisation_assumed, only_7_days, instance_dispersion（CV 0.238 → 仍可信） |
| vendor-b/acc-1 | 670,031,226.069765 | 409,290,285.714286 .. 542,327,204.081633 | 7 days | normalisation_assumed, only_7_days, rate_unstable（D-23：×5 是换算口径，评审的「不可比较」已撤销；CV 0.0596） |
| vendor-d/acc-1 | 5,440,666,036 | 787,737,789.473684 .. 9,338,170,530.76923 | Month | rate_unstable, method_sensitivity_wide（CV 0.4232 → **参考**徽章，不标可信） |
| vendor-d/acc-2 | 3,544,833,383.783784 | 998,790,256.25 .. 9,621,104,483.333334 | Month | instance_dispersion, rate_unstable, method_sensitivity_very_wide（CV 1.0165 → 参考；上界不可用） |

**四列里第二列（点估计）与上一版逐位相同**；第三列（区间）变宽了，因为 D-27 要求
「误差带不得窄于方法敏感性带」：同一批数据按 1/7/14 天三种窗口各算一遍月额度，取
最小值/最大值与原有区间**取并集**。vendor-d/acc-1 是差距最大的一个——1 天窗口
6.11B、7 天 5.12B、14 天 5.54B，**换窗口长度结论相差 11.85 倍**，旧版只印
5.426B..5.455B（±0.27%），把方法本身的不确定性藏掉了；现在带是 0.788B..9.338B，
并因为 CV 0.4232 > 0.30 被降为「参考」而不是「可信」。
| vendor-e/acc-1..4 | 不可估 | — | — | amount_window, no_interval_source |
| vendor-c/acc-1、vendor-c/acc-2 | 不可估 | — | — | no_quota_card |

四个点估计与 Python 逐位相同（含最后一位 ulp：JS 用 BigInt 复刻 CPython 的
`round()` 半偶舍入，用 Neumaier 求和复刻 `sum()`）。

### 口径：v0.3.0 起含缓存（D-24）

`tokens_total = in + out + cache_read + cache_write`。**不含 `reasoning`**：magpie 的
`out` 本身是 `Output - Reasoning`（`internal/usage/ledger.go`），reasoning 是 `out` 的
子集，再加一遍就是重复计数——旧字段 `tokens_all` 正是这样错的，已在 schema `/3` 撤掉
（旧名列在 `meta.deprecated_fields`）。

同一份快照上四个数字因为换口径放大 **16–24 倍**（这份数据里 `cache_read` 91.8 亿
token，是 `in + out` 的 24 倍）。**数字变大不是额度变大**；跨账号的可比性也下降了
（缓存命中率是用法属性），与网关自己 `holds.tokens`（`in + out`）也不再能直接相减——
三条后果写在 `docs/RISKS.md`。

旧口径没删：`windows[].tokens_io`、`monthly[].alt_basis`（用 `tokens_io` 整跑一遍的
额度与区间，不是按比例缩放）仍在报告里，第 3 层多印一行「旧口径（仅输入+输出）」，
`--tokens io` 可整体回退。

### 现在不能拿去比较的数字

评审四评的标注写在 `data/caveats.json`（带日期与来源），页面每张卡上、页面顶部
都会显示，**数字本身不改、不抹**。当前只剩一条：

- `vendor-d/acc-2`：**上界别用**。区间上沿来自单个离散实例，只可看下界，
  点估计只作参考。

`vendor-b/acc-1` 那条 `do_not_compare` 已按用户裁决 **D-23 撤销**（条目删除，不是改写）：
7 天额度一律 ×5，×5 是换算口径而不是估计量；窗口打到 100% 时 `ΣT/ΣΔ` 就是该额度的
直接测量，饱和之后 Δ=0 的 token 不进分母，不会高估。因此「7 天速率不能代表整月」
这条论证作废，面板也不再出现这类措辞。它现在只是一个普通的 `参考` 值。

vendor-a（977.43M）与 vendor-d/acc-1（5.44B）仍是**参考值**：vendor-a 是 7 天额度 ×5 且带
实例离散，vendor-d/acc-1 的窗口内速率前后半段差 1.21 倍（`rate_unstable`）。引用必须
同时给区间，并写明「参考」。换口径后 vendor-a 的 `rate_unstable` 消失（1.229 → 1.167，
在 1.2 门槛内，判据没改，是数据判决变了），vendor-b/acc-1 反而从平稳变成 1.2947。
也就是说：目前没有哪个数字适合拿去做「谁比谁多」的比较。

## 真实网关取证（内网网关，gateway 0.1.5559）

- 全量首拉：22.3s，83082 条流水 / 167 页；此后增量每轮 <1s（水位线）。
- 库内累计 102,732 条流水、3402 条额度采样；10 个账户、8 张额度卡、23 个窗口（6 ok）。
- 采样 60 秒（idle 15 / burst 3 / window 9）：首轮成功，4 个请求、40 条采样、
  0 变化、0 burst、0 错误（预算 120/h、12 burst/h 远未触顶）。
- 报告与 fixture 上的 Python 基线给出同样的四个点估计；本机证书的
  `pagination_unverified` 警告来自真实网关的变更流不自带 `total`（见 RISKS）。
  这条在本版**不再是默认路径的结果**：SPEC A-3 起默认走 offset 分页（`period`
  回显 + `total` 对账），keyset 只能显式开启，且不参与对账。

## 版本对齐

- 对齐目标：Python 参考实现 **v0.4.3.1**（proto commit `4e9274c`；上一基线 `1e625e5`
  = v0.4.3）。`golden/report-python.json` 与 `golden/provenance.json` 记录基线与做法。
- 插件版本 `1.1.0`（SPEC `67064b1`，A-22 / D-67：界面按用户体验重做，零估算改动），`PROTO_VERSION` = `0.4.3.1`。两个数字自 0.4.4 起**故意不同**：
  插件 0.4.4 是 D-37（参数/选项结构性守卫，零估算改动）、0.4.5 是 D-39 #1/#2（开关不再
  解析取值、版本对两处可见，同样零估算改动）、0.4.6 是 D-41/D-42（采样节奏与采集窗口）、
  0.4.7 是 D-44（增量水位 + 每轮预算 + 指数退避）、0.5.0 是 D-46（持续直读，默认仍关闭）、
  0.5.6 是 D-55（保留策略口径成表，行为不变），
  这些仍然零估算改动，proto 那边是 D-36 #3
  （`period_source` 收敛为 `vendor_echoed | null`）；合起来仍然"改的是说得清，算得准那块
  一字未动"，四个 headline 逐位不变。两个数字现在都能从产物上读到：`/health.version`
  （插件）与 `/health.tool_version`（参考实现），以及 `golden/provenance.json` 的
  `plugin` / `reference` 两块。
  `src/version.js` 从 v0.2.6 起把 `VERSION`（插件包版本，`/health` 里的 `version`）与
  `PROTO_VERSION`（对齐的参考实现，`meta.tool_version`）分开，接口没变。
  `report_schema` 升到 `magpie-quota.report/4`：改名/撤掉的旧字段（`tokens_all` 一族、
  `attribution.tokens_io_*`、`config.tokens_basis` 语义）全列在 `meta.deprecated_fields`，
  不再被读取。
- v0.2.4 在插件侧同步的四件事（与 `c5c0feb` 同版）：① offset 采集的快照也写
  `completeness_evidence`（`count+coverage`）与 `period_coverage`/`tombstones_seen`/
  `rows_unique_before_period`，面板不再把一份已对账的快照显示成"无证据"；② 不属于任何
  账号的采样序列会被命名（`history_series_unjoined_native_label` /
  `history_series_unjoined_pin_unknown`）并在面板顶部给出 `--pin-map` 修复提示，不再静默
  忽略；③ `isSliding` 读同一份 `cfg`（`historyForEstimate(cfg)` → `buildSnapshot(…, cfg)`），
  与估计器不再靠人工同步常量；④ `meta.deprecated_fields` 补
  `request.rows_read_before_period`。**数字不变**：这一版改的是证据记录与序列拼接。
- **v0.2.6 只动投递与运维面，不动估算**：默认端口 3497（原 3477 在真机上被社区插件
  `@magpie-community/page-model-quota` 占着）；端口被占从「一句 errno + 永久失败」改成
  「一句带修法的话 + 退避重试（1s/2s/4s…60s）自愈」；页面所有地址改**相对路径**（真机上
  根绝对路径 `/app.js` 在反代形态解析到 GUI 根 3430，整页 CORS 起不来）；CSP 显式列源并
  允许 magpie 窗口作父帧（`wails:`、`http://wails.localhost`）；所有响应带
  `access-control-allow-origin: null`（沙箱 frame 的 origin 就是 `null`，模块脚本按 CORS 取）。四个数字逐位不变，
  `sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`。
- **v0.2.7 只动页面，不动估算**：面板重排为四层（见上一节），新增 `src/humanize.js`（码 → 人话）
  与 `tools/preview.mjs`（离线预览）。报告 schema、`tool_version`、四个 headline 数字逐位不变；
  `/` 之外新增两个静态模块 `src/humanize.js`、`src/config.js`（面板的模块图，仍在相对路径与反代前缀下）。
  一个连带修正：第 3 层把 `ΣΔ` / 已用百分比按百分数打印（旧版把 0.96 打成 `9600.0%`）。
- **v0.2.8 只动页面，不动估算，随本版一起发布（没有单独的 0.2.8 包）**：① 窗口回滚后
  本期无数字时，卡底多一行小灰字（主位置仍写「没有数字」，`quota_month` 仍为 `null`，
  报告没新增字段）；② 按 D-23 撤销 `vendor-b/acc-1` 的 `do_not_compare`，第 1/2 层改为
  「月总额度 = 7 天额度 × 5（4 周 28 天 + 剩余天数按同一上限再计一期）」。这两条在 0.3.0
  上面原样保留，只是那行小灰字里的数字换成了新口径。
- **v0.3.0 换口径（D-24，唯一的破坏性变更）**：月额度从 `tokens_io`（in+out）改为
  `tokens_total`（in+out+cache_read+cache_write），四个 headline 数字随之放大 16–24 倍；
  `tokens_all`（把 `reasoning` 又加一遍）撤下，schema 升 `/3`；`tokens_io` 保留为副口径
  （`windows[].tokens_io`、`monthly[].alt_basis`、`--tokens io`）。判据（比例门、门槛、
  离散带、cap 判定）一条没改，但它们是 token 的比值，换口径后个别账户的判决会变：
  vendor-a 的 `rate_unstable` 消失（1.229 → 1.167），vendor-b/acc-1 变成 1.2947。
  `sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`（基线 `3c604b3`）。
- **v0.3.1 只动数字的写法，不动数字**：① `humanTokens` 补了 `T`（1e12）这一级，
  零头上限补一个进位规则——`999,995,000` 读作 `1.00B` 而不是 `1000.00M`，任何一级都不在
  有更大邻居时印 `1000.00`；② 第 3 层「技术细节」里多一行**精确整数**（`5,440,666,036`），
  第 1/2 层的 `5.44B` 只是两位小数简写，不会被当成唯一一份数；③ 误差带走同一套单位，
  `low ≤ point ≤ high` 在显示层也成立（`tests/units.test.js` 走过 1000+ 组边界三元组）。
  报告数值、schema `/3`、`tool_version` 都不变，`sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`
  （**没有** `--update`）。注意：`mqproto` 的 `human_tokens` 还没有 T 这一级，
  当前基线的 9 处缩写都不在进位边上；一旦有进位边的数字进报告文本，golden 会先失败，
  那时要把同一条规则移植进 `mqproto` 再钉基线，而不是改 JS 凑数（RISKS「单位与显示」）。
- **v0.4.2 收口 D-32，点数一字未动**：① 敏感性档位受窗口长度约束（`Month` → 1/7/14，
  `7 days` → 只 1/7，`5 hours` → 无敏感性块，与 D-13 一致）；报告新增
  `sensitivity.span_days`，面板标题只列真实在用的档位。② 锚点闭合：
  `n + skipped_insufficient + crossed_resets == anchors_total`，空档的 `reason`
  区分 `crosses_reset` / `insufficient_samples` / `crosses_reset_and_insufficient`
  （vendor-a 1 天档 33+5+3=41、7 天档 0+0+41=41；acc-1 三档分别 43+22+0、61+1+3、27+0+38 = 65）。③ 页面按
  `quota_month` 降序，带重叠的归一组、组内 pin 序并标「带重叠，不可排序」。
  ④ `grade` 与徽章彻底分开：`grade = ok` 不会让卡片变「可信」，四个账号仍是「参考」。
  ⑤ `request.period_echoed` 不再是恒 null 的死字段：offset 拉动把逐页核对过的回显写进
  快照与报告（`period_source = vendor_echoed`）。⑥ 面板「误差带来源」改说人话
  （统计带），并写明「5 小时窗口不折算成月额度（D-13）」。四个 headline 与
  `GOLDEN PASS (rtol 0)` 均未变（proto `c4c2733`、schema 仍 `/4`，只做加法）。
- **v0.4.3 收口 D-35，点数一字未动**：① 原因码一律有中文——`model_batch_mix_differs`
  曾经在真报告里出现 7 次纯英文（全在卡片的原始 JSON 里），现在第 3 层的「原因码原文」
  按这张卡实际出现的全部码逐条列中文注释，`REASONS_ZH`（第 3 层）与 `PHRASES`
  （第 1/2 层）由 `tests/reason_codes.test.js` 双向查全，没登记的新码写成
  `xxx — 这个码还没有中文说明（属于缺陷…）` 而不是裸奔。② `period_source ===
  'client_filtered'` 这条死分支删掉：契约只有 `vendor_echoed` / `null`，留着它会让带该值
  的快照免掉 `rows_kept` 对账。③ 带重叠的组说明不再预设"两边"，三个账号并成一组时写
  "这些账号的发布带互相重叠"。④ 只有一档窗口长度有数字时 `sensitivity.ratio_extremes`
  是 `null`（v0.4.2 报的 vendor-a 1.57 / acc-2 2.33 是那一档自己的离散），面板同时隐去两个比值。
  ⑤ 测试超时进仓库（`bunfig.toml` + `tests/setup.js`，`[test] timeout` 键在 bun 1.4.5
  被解析但忽略，所以走 preload）：**裸跑 `bun test` 全绿**。schema 仍 `/4`，
  `sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`（基线重钉到 proto `1e625e5`）。
- **v0.5.0 落 D-46（持续直读供应商），点数一字未动**：新增一个显式开关
  （`sustainedLive` / `--sustained-live`，**默认关闭**），打开后每 **10 秒**发一次
  `GET /magpie/quotas?kept=0`（真问供应商，≈8,640 次/天），样本 `source=live`。
  （**这条已被 v0.5.1 的 D-47 取代**：magpie 的 `kept=0` 有 60 秒缓存下限，10 秒拿不到更新的数；
  下面是 0.5.0 发布当时的行为记录，别照着装。）
  ① 样本来源由请求**推导**：缓存读 `source=poll`，直读 `source=live`，没有参数可以
  把缓存值标成直读（`collectCards` 不接受 `source` 入参）。② `/health.runtime.sampling`
  给出 `mode=live`、`interval_seconds=10`、`last_read.kept=false`、`requests_today`、
  `live_reads`、`live_reads_today`、`skipped_total`、`degraded`/`degraded_reason`/
  `next_retry_at`，页面第一行写「直读供应商，每 10 秒」+「今日直读 N 次」。
  ③ **安全阀**：429/5xx 立即退避 30s→900s（永不停止）并标 `degraded`，失败期间不写样本、
  不拿缓存值顶替；每次读数只发一个 GET（采样器自己的退避就是唯一的重试策略）。
  ④ **不堆叠**：上一轮未返回时跳过下一个 10s 边界并计数（`reading_skipped`），不排队。
  ⑤ **A-2 不变**：默认仍是 `kept=1`，持续直读是操作者的选择；与 burst 同开时持续直读优先
  （`burst_suppressed_by_sustained=true`）。⑥ **诚实的预期**：10 秒降低的是「看见变化的
  延迟」，不是「刻度」——只给整百分点的供应商（如 vendor-d）量化误差仍是 ±1 点。
  证据：`tests/sustained_live.test.js`（120s 虚拟时钟 = 12 次 live 读、URL 全为 `kept=0`、
  库里全是 `source=live`；429 零样本 + 退避；慢响应 5 读 4 跳过；默认路径全 `kept=1`；
  `/health` 端到端）。schema 仍 `/4`，`sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`，
  四个 headline 逐位不变（基线 proto `4e9274c`）。
- **v0.5.1 把持续直读改成 60 秒（D-47），点数一字未动**：真机实测 + 源码确认 magpie 的
  `kept=0` 有 **60 秒缓存下限**（`internal/provider/subscription_usage.go:444`：
  `time.Since(c.at) < time.Minute` 时直接返回缓存，且不发起供应商读取）。25 秒内连发 12 次
  `kept=0`，四个供应商的 `readAt` 完全不动；隔 80 秒再问才前进——所以 0.5.0 的 10 秒是
  **6 次读同一份缓存**（8,640 次/天）。① 默认间隔 **60 秒**、请求量 **1,440 次/天**；
  ② 间隔被设成 <60 秒时**夹到 60**（不报错），`/health.runtime.sampling.interval_clamped_from`
  回显被设的原值，第 3 层写一句「间隔被设成 10 秒…实际按 60 秒跑」；把间隔设成 >60 会被遵守；
  ③ 页面第一行改成「直读供应商，每 60 秒（magpie 的缓存下限，更短拿不到更新的数）」，
  `interval_why` 写明「60 秒是 magpie 的缓存下限（D-47），更短不会拿到更新的数」。
  证据：`tests/sustained_live.test.js`（120 秒虚拟时钟 = **2 次** live 读、URL 全 `kept=0`；
  传 10 → 生效 60 且 `interval_clamped_from: 10`；传 120 → 生效 120；429 零样本 + 退避；
  150 秒慢响应 = 4 读 3 跳过；默认路径全 `kept=1`；`/health` 端到端）。schema 仍 `/4`，
  `sh tools/golden.sh` 仍 `GOLDEN PASS / rtol 0`，四个 headline 逐位不变（基线 proto `4e9274c`）。
- **v0.4.6 修 D-42（采集在真实数据量下跑不完）并落 D-41（采样节奏），点数一字未动**：
  真机 <gateway-host> 上 45 天窗口有 108,373 行 usage（217 页 × 500），而 0.4.5 每轮固定 40 页
  （20,000 行）→ 每轮 `pagination_truncated`、周期记错、不写数据；0.2.7 同一个病
  （`budget_exceeded — pull took longer than 300s` × 5 后 `stopped_too_many_errors`，五小时没
  再读过账本）。所以本版改的是**怎么把行读进库**，不是怎么算：
  ① **增量窗口**：从库里最新的 usage 行往前留 2h 重叠开始读，只有空库/首跑才读整个 45 天窗口；
  ② **自适应页数**：`ceil(total_reported/limit) + 3` 页，硬顶 400 页（20 万行），到顶仍记
  `truncated` 而不是静默成功；
  ③ **进度可续**：一轮超时/超预算/某页 5xx 不再整轮作废——已抓到的行写库，`usage.pending`
  记住 period 与 offset，下一轮从那里接着读（跨过 1 小时作废重读，并写日志）；
  ④ **新鲜度可见**：`/health.freshness`、`/summary.freshness`、页面第一行都说「数据停在 X
  （N 分钟前）」，超过 30 分钟直接标「数据不新」——真机那五小时里页面看起来是新的，人因此
  把"没采到"读成"算不出来"；
  ⑤ **D-41 忙时 10 秒直读**：burst 窗口（60s）内每次读数都是 `kept: 0` 直读供应商，窗口外一律
  `kept: 1` 缓存；每小时最多 12 次窗口（约 72 次直读，仍在 120/h 上限内），`live_by_default`
  仍是 `false`；页面第一行与 `/health.runtime.sampling` 一眼能看出"现在是不是直读"。
  证据：`tests/incremental_window.test.js` 用 108,373 行 / 217 页的合成账本证明一轮读完、
  下一轮只读 1–2 页；`tools/volume_check.mjs` 打印每轮请求数/页数/耗时。schema 仍 `/4`，
  `sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`，四个 headline 逐位不变（基线 proto `4e9274c`）。
- **v0.4.5 修 D-39 #1/#2，点数一字未动**：① **开关一律按名字拒绝带值**（D-39 #1）。
  0.4.4 里 `collect --dry-run 5` 会**真的跑一轮**：`5` 被当成 `--dry-run` 的值，`flag('5')`
  为假，于是发了 5 个 GET 并写库（accounts/quota_cards/quota_samples/runs 各 1 行，exit 0），
  而操作者以为在看预演；`collect --dry-run 5 --live` 更严重——那 5 个请求里 `GET
  /magpie/quotas` **不带 `kept=1`**，是真的读了供应商额度。现在这类输入在**构造 plan 时**
  就报错（exit 3、一句带修法的话），在任何连接、任何 SQLite 文件之前：`--dry-run 5`、
  `--dry-run=5`、`--dry-run 5 --live` 均为零请求、零 db 文件；`--dry-run` 单独用时仍是零请求
  零写入的预演。同一条规则扫过全部开关：`--live`、`--no-live`、`--no-dry-run`、`--no-burst`、
  `--port-auto`、`--no-collect`、`--live-by-default`、`--no-live-by-default`、`estimate --json`；
  **唯一例外是 `--burst 5`**（开关兼间隔，D-38 #5 的文档行为，仍然合法）。错误信息写明正确
  用法：`--dry-run` 说的是一件事，想吃多个周期该用 `sample --duration <seconds>`。规则表在
  `src/flags.js`，用例 `tests/flag_values.test.js`（真子进程 + 数请求的桩网关 + 断言 db 文件
  不存在）。② **版本对两处可见**（D-39 #2）：`/health.tool_version` 曾是恒 `null`（恒 null 的
  字段等于没有字段），现在是 `PROTO_VERSION` = `0.4.3.1`，与 `version`（插件 `0.4.5`）并列；
  `golden/provenance.json` 增加 `plugin: {version, commit}`，与原来的 `reference` 并排，
  `--update` 时一起写。用例 `tests/version_pair.test.js`。③ `serve` 摘要的 `key_sent` 读错了
  字段（`collector._key`，而 key 在 `collector.client._key`），于是回显**恒为 false**——现在
  读真实字段，用例 `tests/serve_summary.test.js` 断言带 key 时为 true、且摘要里不出现明文。
  ④ 文档示例自相矛盾：`sample --dry-run --duration 60` 在 0.4.4/0.4.5 下会被拒（exit 3），
  README 与 INSTALL 三处改成 `sample --duration 60`（sample 本来就是 dry run），并写明
  `--dry-run 5` 会被拒绝。schema 仍 `/4`，四个 headline 逐位不变，`sh tools/golden.sh`
  仍 `IDENTICAL / rtol 0`（基线 proto 仍是 `4e9274c` = v0.4.3.1）。
- **v0.4.4 修 F-2 与 D-37，点数一字未动**：① `collect --pagination <mode>` 在 0.4.3 里
  被 CLI 静默丢弃（`new Collector({…})` 少了一个字段），`offset` 与 `keyset` 发出的请求
  **逐字相同**，而 `--dry-run` 却打印 `keyset`。现在每个命令有一条 **plan**（键就是它接受
  的参数）一条 **wiring**（它要做的事，作为数据），执行对象只从 wiring 里造，pagination 一路
  到 `Collector` 与 `cycle()`；`--dry-run` 打印 `collector.pagination`（在用的那个），
  未知模式按名字拒绝（exit 3）。证据：`tests/cli_pagination.test.js` 对同一桩网关断言两种
  模式的请求行不同、且 dry-run 与实际一致。② **结构性守卫**（D-37 #2）：
  `tests/args_guard.test.js` 从 `COMMAND_ARGS`（由 plan 反射而来）与 `RUNTIME_KEYS` 枚举
  每个参数/选项，逐个探针证明"值到达执行点"或"按名字被拒绝"，漏一个探针也算失败；
  `tests/config_guard.test.js` 用同一规矩扫配置键（D-28 的复发方式）。守卫第一次跑就抓到
  真问题：`keyFile` 在 `RUNTIME_KEYS` 里被允许、`startPlugin` 却没有读它；
  `instance_band_min_instances` 声明了、读它的是字面量 2。两者都已接上。③ `--burst`/`--burst 5`
  的语义写清（裸 `--burst` = 文档里的 5s，`Number(true) === 1` 是旧事故；`--burst 5` 现在
  会真的打开 burst）；`--burst --no-burst` 之类的自相矛盾按名字拒绝。④ `sample --dry-run`
  不再是"接受了但没人读"的开关：sample 本来就是 dry run，该 flag 现在被显式拒绝。⑤ P3-2/P3-3
  措辞收口：敏感性那句从「结论相差约 1.2 倍」改成「点估计中位数之比为 1.2 倍」；
  `band_source` 的措辞对齐 ADR（发布带 = 统计带 = 实例分位带 ∪ 边界带；`used: none`
  是"不发布误差带"，不是"只用边界精度"）。⑥ 单档失效的裁决编号在注释与面板文案里
  统一成 **D-36 #1**（此前写的 D-31/D-35 #4 不是裁决处）。schema 仍 `/4`，
  `sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`（基线重钉到 proto `4e9274c` = v0.4.3.1）。
- **v0.4.0 动了估算，但没动点估计**（SPEC B-8 / B-9，docs@`03ed68f`）：① 报告新增
  `monthly[].sensitivity`——同一批数据按 **1/7/14 天**三种窗口各算一遍月额度（锚点法：
  每个区间的终点与 `as_of` 都是锚点，每个锚点取「结束在 (a-D, a] 的区间」求和），
  `windows[{days, quota_month, n, delta, low, high, cv}]`，`cv` 取三档里**最差**的一档
  （不是平均，否则噪声最大的窗口被平均掉）；最终误差带 = 原区间带与敏感性带**取并集**
  （只加宽，不收窄），点估计永不因带变化而移动，`band_excludes_point` 只作诊断。
  ② CV > 0.30 不得标「可信」、> 0.60 降为「参考」+`method_sensitivity_very_wide`
  （阈值可配，三档窗口长度**不可配**——可配就等于允许挑一组同意的窗口）。③ B-9：
  `monthly[].basis_mix = {in, out, cache_read, cache_write, cache_read_share, total}`，
  面板 ⓘ 一句「月额度里约 96% 是缓存读取，它衡量的是能过多少上下文，不是能产出多少新内容」。
  四个 headline 点估计逐位不变（`sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`，基线
  `3a058a8`）；变宽的是带，acc-1 从 21.6M 宽变成 6.24B 宽。④ 顺带把 ADR §4.11 第 3 条
  （D-16 的修订）落进代码：模型级「边批次与窗口混合比相差 > 0.5%」不再只在 1% 阈值下发一条
  `info` 诊断，而是给该模型 `reference_only: true` + `reasons` 里的
  `model_batch_mix_differs`——**命名，不撤回数字**。
- **与 0.2.7 及更早的数字不可逐位比较**：那些数字是 `tokens_io` 口径（232,509,748.958333 /
  164,058,354.054054 / 60,530,335.47466 / 27,659,296.51163）；要对照就在同一份报告里看
  `monthly[].alt_basis`，它就是旧口径重跑的结果。
- **v0.2.5（T1）在插件侧同步的一件事**：offset 回退的 `period` 是网关本地墙钟、分钟精度、
  无偏移（proto NOTES.md §4），v0.2.4 用 UTC 格式化，遇到 +08:00 网关等于请求一个「8 小时前」
  的窗口——回显字符串看不出差别，只有下游的 `range_not_honoured` / `range_not_reached`
  能发现。现在时区**必须**来自 `serverTzOffset`（选项 / `--server-tz-offset` /
  `MAGPIE_SERVER_TZ`）或网关自己 `readAt` 上的偏移，两者都没有就 `server_tz_unknown` 拒绝，
  不猜 UTC；`request.tz` 也不再写死 `'UTC'`（不知道就是 `null`）。JS 侧不解析 `period`
  （它由 range 推导），所以 `request.period_bounds` 恒为 `null`——那是"这侧没有第二份账可对"，
  不是"检查过没问题"。数字同样不变。

## 生产默认值（比 0.1.0 更保守）

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 流水（账本）采集间隔 | **900s（15 分钟）** | 只读账本尾部：水位 = **上一轮认证窗口终点**（`usage.certified`，只有 `rows_in_store == total_reported` 的那一轮才写），从水位往前 2h 重叠（`incremental_overlap_seconds`）；新库 / 无证书 / 前缀计数对不上（`gap`）才读整个窗口；`RUNTIME_DEFAULTS.usage.interval_seconds`（D-44 #1） |
| 单轮时间预算 | **300s，可配**（`maxSeconds` / `--max-seconds` / 插件选项，`0` = 不限） | 每轮重新计时，用完就停在页与页之间：已抓的行留在库里、`usage.pending` 记住 offset，下一轮接着读（绝不整轮丢弃）。0.4.6 把它当成进程级 deadline，进程跑满 5 分钟后每一次拉取都立刻 `budget_exceeded`（D-44 #3） |
| 连续失败 | **指数退避 30s→60s→…，上限 15 分钟，永不停止** | 每成功一轮计数器归零（抖动不会继承上一次的长等待）；状态在 `/health.collection`、`/summary.collection`、页面第一行（「采集中断，正在退避，下次重试 X」）与 ⓘ 里同一份；0.4.6 五次失败后 `stopped_too_many_errors` 永久停摆（D-44 #2） |
| 单轮分页上限 | **自适应：`ceil(total/limit)+3` 页，硬顶 400 页** | 真机 108,373 行 = 217 页，自适应正是为它；硬顶 = 20 万行，到顶记 `truncated` 并从停下的 offset 续读（`usage.pending`），不整轮作废。只有拿到 `total` 之前才用盲顶 40 页（`max_pages_per_run`） |
| 断点续采 | **1 小时内可续，跨期作废** | `resume_max_age_seconds`；作废时写日志并按新窗口从头读，绝不把旧 offset 套到滑动后的新窗口上 |
| 数据新鲜度 | **≤900s 算准时，>1800s 标「数据不新」** | `RUNTIME_DEFAULTS.freshness`；`/health.freshness`、`/summary.freshness`、页面第一行同一份判断（`src/freshness.js`） |
| 额度读取 | **优先 `?kept=1`（magpie 缓存，不问供应商）** | 缓存读间隔 ≥900s |
| live 真读供应商 | **≥600s 一次，且默认关闭** | 关闭来自 `RUNTIME_DEFAULTS.quota.live_by_default`（被代码读取，`QuotaSampler.liveByDefault`）；`--live` / `--no-live` 三态覆盖；不足间隔自动回退缓存并记 `live_throttled` 事件 |
| 抓边 burst（忙时直读） | **默认关闭；打开后窗口内 10s 一次直读供应商** | D-41：开关是 `RUNTIME_DEFAULTS.quota.burst_enabled`（`QuotaSampler` 读它）；打开还要有窗口与预算（默认 60s / 10s 间隔 / 12 次/时 ≈ 72 次直读），`--burst` / `--no-burst` 覆盖；窗口外一律 `kept=1`，`live_by_default` 仍为 `false`；关闭时记 `burst_disabled`，打开时 `burst_start` 与 `/health.runtime.sampling` 都可观察 |
| 数据纪元（A-11/D-49，v0.5.2/0.5.3） | **`2026-12-07T01:42:21Z`（0.5.1 上线那一刻），不用填** | 选项 `dataSince` / `--data-since`；只算纪元之后的读数、流水与额度卡，更早的**留在库里**（`epoch = 0`）不删（0.5.6 / D-55 起有纪元时保留策略完全不删，`/health.retention` 的 `pruning_disabled=true` 就是这条）。门槛：有效区间 **≥3** 且占用累计 **≥3 个百分点**，两样都够才出数；不够时账号是**「积累中」**（有进度、无数字，绝不写 0、绝不拿旧数顶）而不是「不可估」。坏值（缺 `Z`、带偏移、裸日期、数字、空串）**按错误退出**（D-39），不回落默认。拉取窗口从纪元开始，并按 `period` 的整分刻度对齐；早于纪元但被网关数进去的行记 `excluded_before_epoch`，等式 `rows_kept + excluded_before_epoch == total_reported` 闭合 |
| 日志滞后（B-2，v0.5.3） | **短尾 = 事实，不是失败** | 网关日志落后墙钟 ~24 分钟：`window.tail_short{gap_seconds, lag_seconds}`、新鲜度 `lagging`、页面 ⓘ 一句话；行照常入库。只有「日志给回比库里更旧的行」和「空库上短尾 >1 小时」会被拒（且先写行再拒） |
| 持续直读供应商（D-46/D-47，v0.5.1；A-17 自 v0.8 起节奏 65s） | **默认关闭；打开后每 65s 一次 `kept=0`**（≈1,329 次/天） | 选项 `sustainedLive: true` / `--sustained-live`；开关是 `RUNTIME_DEFAULTS.quota.sustained_live`（`QuotaSampler.sustained` 读它）；**60 秒是 magpie 的缓存下限（D-47）**，间隔 <60s 夹到 60 并在 `/health.runtime.sampling.interval_clamped_from` 回显；样本 `source=live`；429/5xx 退避 30s→900s + `degraded`；慢响应跳过并记 `skipped_total`；与 burst 同开时持续直读优先。**降低的是看见变化的延迟，不是刻度**：整百分点供应商仍是 ±1 点 |
| 流水分页 | **offset 默认**（`period` 回显 + `total` 对账） | SPEC A-3：keyset 变更流没有 `total`，不能作对账路径，只能 `--pagination keyset` 显式开启；`auto` 也要求探针同时看到回显与计数。`collect --pagination` 与 `serve` 的 `pagination` 选项都真的到达执行点（`tests/cli_pagination.test.js`、`tests/args_guard.test.js`） |
| 全局限流 | **每账号 120 请求/小时**（持续直读模式下仍标 `hourly_cap_applies=false`） | 一次 `GET /magpie/quotas?kept=1` 覆盖全部账号，所以这个全局上限同时是每账号上限；超限退避并写 `budget_exhausted` 事件。持续直读在 65 秒节奏下约 55 次/小时，本来就在 120 之内；D-46 模式下该上限仍不参与门控，安全阀是 429/5xx 退避 |
| 落盘 | 插件自己的数据目录（默认 `~/.magpie-quota`，0700/0600） | 不写 magpie 配置；不存 key / header / 请求体 |

装进 magpie、安装演练单、回滚：见 [`docs/INSTALL.md`](docs/INSTALL.md)。
