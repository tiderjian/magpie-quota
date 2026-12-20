# 能信什么、没验过什么、和 Python 差在哪

> **版本注（0.9.4 / SPEC 4bbe76b）**：下文按 v0.3.0 基线写作，数值结论仍然成立；
> 但**界面自 0.9.x 起已改版**——原来的「技术细节 / 技术审计 / 原因码 / 术语表」
> 折叠全部删除，改为「统计明细」5 列区间表 + 合计行（A-19）。文中凡是让你
> 「点开技术细节看精确值 / 原因码 / 误差带来源」的步骤，**在 0.9.x 界面上已不
> 存在**，这些字段只在 `/report` JSON 与报告文件里保留（排障走 JSON）。采样节奏
> 为 **65 秒**（非 1800）；`dataSince` 纪元自 0.8.5 起不变，升级为 B 类。
> 合计行新增倍数说明（如「（= 7 天额度 × 5）」，取自报告字段），7 天窗口月额度
> = 7 天额度 × 5，用户可自行验算。

结论先行：

1. **估算器与 Python v0.3.0 逐位相同**——同一份真实 snapshot 上 `rtol 0`
   （`IDENTICAL: no structural or numeric difference`），包括浮点最后一位。
   所以「同一个输入给出的数字是否一样」这件事已经验过，不是推断。
   **v0.3.0 换了口径**（`tokens_total` = in+out+cache_read+cache_write，D-24），
   数字因此放大 16–24 倍；与 0.2.7 及更早的数字不可逐位比较，对照见 D 节与 README。
2. **页面在真 magpie 里没跑过**（禁止装到 <gateway>（内网地址略），本机也没有 magpie）。
   页面的跳转、`magpie.service`、502 重试那条路是读源码对齐的，未实机执行。
3. **采集器与 Python 工具有三处行为差异**（不是估算差异），见 B 节；其中
   `kept=1` 采样源与「无 period 客户侧过滤」会影响真实输入，进而影响数字。
4. **四个账户有数字、但都只作参考**，四个账户和两个无卡账户不可估——不给 0，
   也不给百分比近似。换口径后没有任何一个数字适合做跨账号比较（见 D 节）。

---

## A. JS 与 Python：数值零差异（已验）

| 项 | Python `mqproto` v0.3.0 (`3c604b3`) | 本插件 JS | 结果 |
| --- | --- | --- | --- |
| 输入 | `fixture/snapshot.json`（sha256 `c2df31d3…a0a5`） | 同一文件（`tests/helpers.js` 先校 sha256，不一致直接失败） | 同 |
| 输出 | `golden/report-python.json`（181722 B） | `tools/golden.sh` 在 `oven/bun:1` 里生成的 `out/golden/js.json` | `compare_json.py --rtol 0`：完全一致 |
| 四个点估计（`tokens_total`） | 977,428,979.298595 / 670,031,226.069765 / 5,440,666,036 / 3,544,833,383.783784 | 同 | 逐位相同 |
| 假阴性风险 | — | 比较按**解析后的值**，跳过 `tool_version`（两边的版本标签本来就该不同）；结构与数值都比 | 无 |

为了让「最后一位」也对上，JS 侧复刻了两处 CPython 语义（这两处不改变方法，
只改变最后一位）：

- `round()`：CPython 对二进制精确值做**半偶舍入**；JS 用 BigInt 复刻
  （`src/time.js`），不用 `Math.round`。
- `sum()`：CPython 3.12 对 float 求和走 Neumaier 补偿求和；JS 用 `pySum`
  复刻，否则 `tokens/sum(delta)` 这类比值会在最后一位分岔。
- `str(float)`、`%.3f`、`%.6g` 的输出格式按 CPython 复刻（`136064388.0`
  必须带 `.0`）。

**边界**：只在一个真实 fixture 上验过零差异。这个 fixture 覆盖 10 个账户、
23 个窗口、4 类理由码、长边/丢弃/实例离散/滑动窗口；其余输入的一致性靠
「逐行移植 + 变异快照单测」保证（`tests/estimate.test.js` 把 fixture 改坏后
断言行为，例如「只改卡片百分比不移动主数字」）。没有做随机 fuzz 对照。

`tools/golden.sh` 的 Python 一半从 **某个提交的干净导出**（`git archive`，当前
`3c604b3`）跑，在 `python:3.12-slim` 里现场生成 expected JSON，不读 `../proto` 的
工作区：参考实现是活的仓库，别人可能正在改（写这份文档时工作区里就有一处未完成的
`sliding_line(points, cfg)` 改动会让工作区跑不起来）。导出里
`mqproto.__version__` 不等于 `EXPECT_VERSION` 时脚本直接失败，不会悄悄换基线。

基线本身是可再生的产物：`golden/report-python.json` + `golden/provenance.json`
（提交、镜像、snapshot 与报告的 sha256、四个 headline 数字）由 `--update` 一次写入，
测试先校验 sha256 再做比较，四个数字从 provenance 读、不写在测试源码里。所以
「Python 出了修正」→ `PROTO_COMMIT=<sha> sh tools/golden.sh` 看差异，
相同才 `--update` 换基线；不相同就改 JS 的实现（不是改基线，更不是改断言）。

## B. 采集器与 Python 工具的行为差异（会影响输入，不是估算差异）

| # | 差异 | 影响 | 处理 |
| --- | --- | --- | --- |
| 1 | 采样默认读网关的**缓存视图** `GET /magpie/quotas?kept=1`；Python 工具直接问原生接口 | 采到的 `left`/`resetsAt` 可能是 magpie 缓存的一刻，而不是采样那一刻 | 想拿原生值用 `--live`。文档写明默认值；两种都记录 `start_source`，估算器不因此改口径 |
| 2 | keyset 变更流**不带 `period`**，也不在客户端做范围过滤（Python 会带绝对 period，网关不回显时置 `period_source="client_filtered"` 并丢掉范围外的行） | 库里可能留下请求范围之外的旧行（`rows_outside_period` 为 null）；窗口门限本来就按窗口边界过滤，所以对点估计无影响，对头部覆盖字段有影响 | 记录在 snapshot 里（`period_source: null`），不假装做过过滤 |
| 3 | 未实现 D-15 的 `feed_probe`（先问「有没有 feed、period 是否回显」）与 `mode_chosen` 字段 | snapshot 里这两个字段为 null；估算器不读它们 | 用 `usage.feed_supported` 探测 + 失败回退 offset 代替，回退后按 `total` 对账 |
| 4 | 库是**多轮增量**拼起来的，而 Python 工具每次都拉一个完整窗口 | 完整性证据是「最后一轮的水位线到底 + 全库行数」；真实网关的变更流不带 `total`，于是报告里会出现 `pagination_unverified` 警告（Python 在它的路径上不会） | 明确打警告，不当成「已核对」；`count_corroborated` 字段如实写 null/false |
| 5 | `rows_read_before_period` = 最后一次拉取去重后的行数，`rows_kept` = 全库行数 | 两者含义不同，估算器在 `feed` 分支里按 Python 的方程解释 | 已按 Python 的 `_snapshot_reconciliation` 分文不差地移植（含 tombstone、`period_source` 例外、`count_corroborated`） |

**未在 Python 上改任何东西来「迁就」JS**；上述差异一律以「JS 侧如实记录 +
文档说明」处理。

## C. 没验证过的（按风险排序）

1. **页面在真 magpie 里**：沙箱 iframe 里 `page/index.html` → 跳 `magpie.service`
   （web）或 `127.0.0.1:<port>`（桌面）这条路到 v0.2.6 才在真机上被证明**两条都踩过坑**
   （<gateway-host>：web 形态根绝对路径整页 CORS 不可用；端口 3477 被占导致服务起不来）。
   现在的保障是：`tests/paths.test.js` 用**真 HTTP** 走一遍反代形态（剥前缀、
   `serviceSelf`、加 magpie 的 sandbox 策略）并取回整条模块图；`tools/delivery.sh` 落两种形态的
   文档、模块图与 CSP。**没有做的**：在真 magpie 里点开页面、在桌面窗口里看渲染——
   本机沙箱里的 Chromium 连 loopback 都开不了 socket（任何 `http://127.0.0.1:…` 都
   `ERR_ACCESS_DENIED`），无头浏览器验证留给了有浏览器的机器（`BROWSER=1 sh tools/delivery.sh`）。
2. **桌面窗口没有 `magpie.service`**：这时靠 `127.0.0.1:3497`（原来是 3477，真机上被占）。
   端口 option（`magpie.page.service {port, option}`）按源码读过 `plugin.ServiceSpec.ServicePort`
   （选项优先、否则清单默认值），没在真机上改过端口——真机上是靠 `magpie plugin options`
   临时解决的，这一点架构师侧已验证。
   **父帧（新风险）**：直连形态下 `frame-ancestors` 由我们这一条说了算，而窗口的父源是
   `wails://localhost`（macOS/Linux）或 `http://wails.localhost`（Windows）。策略里已放行这两个
   （见 INSTALL「两种投递形态」），但**没有在 Wails 窗口里实测**：只按
   `internal/gui/pluginpage_window_test.go` 的注释与 `ownSources` 的注释判断。若某平台的窗口源
   另有其名，症状是面板在桌面窗口里空白（DevTools 里有 `frame-ancestors` 拒绝），修法是在
   `src/service.js` 的 `pagePolicy` 里补那个源。
3. **magpie 的 Bun host 加载本包 `main`**：`src/host.mjs` 在加载时就
   `Bun.serve`。host 的加载契约（重复加载、崩溃重启、多实例并发占端口）只用
   docker 里手工测过，没在 magpie host 里测。
4. **网关版本漂移**：真实证据全部来自 gateway `0.1.5559`。更新版本后变更流是否
   开始带 `total`、额度卡形状是否变化，未知；估算器对缺字段一律降级、不编数。
5. **采样预算没触顶过**：真实只跑 60 秒（4 请求/40 条采样/0 burst），
   120 请求/时、12 burst/时、闲时 10 分钟这些上限只有单测覆盖
   （`tests/sampler.test.js`），没有跑满一小时的证据。
6. **docker 镜像用移动 tag** `oven/bun:1`：不同时间的镜像里 `bun:sqlite` 版本
   可能不同；`ALTER TABLE` 迁移在旧库上测过，未跨 bun 大版本测。
7. **升级路径**：从旧库（没有 `start_source`/`k` 列的）升级时列会被补上，
   但**必须在升级后至少跑一轮采集**才会写入完整性证据（`meta.usage.pull_stats`）；
   否则报告会按「feed 未到底」把全部账户判为不可估。这是刻意的（宁缺勿假）。

## D0. 评审标注（`data/caveats.json`）

估算器只能说自己证据支持什么；评审可能知道得更多（「这个窗口饱和了」「这个上界来自
单个离散实例」）。在修正进入参考实现之前，这类知识作为**带日期和来源的标注**挂在
数字旁边：`data/caveats.json` → `src/caveats.js` → 每张卡 + 页面顶部 + `/summary`
的 `caveat` 字段。

硬规则：标注**不新增、不改动、不四舍五入**任何数字；不可估的账户加了标注仍然是
「不可估」；C 系列修正落地、按 `tools/golden.sh --update` 换基线之后，条目要**删掉**
而不是改成「看起来还行」。

当前一条：

- `vendor-d/acc-2`：`upper_bound_unusable` — 上界来自单个离散实例。

已撤销一条：`vendor-b/acc-1` 的 `do_not_compare` 按用户裁决 D-23 删掉（不是改写成
「看起来还行」）。理由：×5 是换算口径而不是估计量，窗口打到 100% 反而是该额度最干净的
测量；「7 天速率不能代表整月」这条论证作废。条目删除等于撤销，历史见本节与 git 记录。

## D. 哪些数字可以引用

| 状态 | 账户 | 怎么读 |
| --- | --- | --- |
| `ok` / 参考值（7 天 ×5 + 实例离散） | vendor-a/acc-1 977.43M | 点估计可用，带区间并写「参考」。换口径后 `rate_unstable` 消失（1.229 → 1.167，判据没改），但仍是 `only_7_days` + `instance_dispersion` |
| `ok` / confidence `conflict`、`rate_unstable` | vendor-b/acc-1 670.03M、vendor-d/acc-1 5.44B | **参考值**：点估计可用，但区间很宽、且窗口内速率前后半段差异超 20%（1.2947 / 1.2058 倍）。引用时必须带区间和「参考」字样。vendor-b 的月总额度口径是 **7 天额度 × 5**（4 周 28 天 + 剩余天数按同一上限再计一期，D-23）；窗口打到 100% 时 `ΣT/ΣΔ` 就是该额度的直接测量 |
| `ok` / 参考值，**上界不可用** | vendor-d/acc-2 3.54B | 上沿来自单个离散实例，评审要求不引用上界；只能看下界，点估计作参考 |
| `not_estimable` `amount_window`、`no_interval_source` | vendor-e/acc-1..4 | **不给数**：卡片是金额/次数窗口，不是 token；也没有足够边界事件。页面显示「不可估 + 理由」，不显示 0 |
| `not_estimable` `no_quota_card` | vendor-c/acc-1、vendor-c/acc-2 | **不给数**：有流水没有额度卡，额度未知 ≠ 0 |

不要这样用：

- 只引用点估计、不带区间——区间就是这个方法的不确定性本身。
- 把 `consistency`（interval vs 整体 T/f）的一致当成独立验证：两者用的是同一批
  token，不一致能说明问题，一致不能证明对（独立检查是 `stability`）。
- 把 5 小时窗口折算成月额度：滑动窗口不产生实例区间，`month_excluded_windows`
  里被排除（D-13），要显示的是 `five_hour_window_excluded` 这条理由。
- 把页面上缺失的数字读成 0。

## E. 运维注意

- 端口冲突：默认 **3497**（3477 在真机上被社区插件占着）。被占时日志给出
  `port 3497 busy: set the plugin option {"port": <free>} —— see docs/INSTALL.md` 与现成的
  `magpie plugin options magpie-quota '{"port": <free>}'`，然后 1s→60s 退避重试自愈。
  **不会**自动换端口（magpie 的页面服务只认选项里的号，换了就是 502）；要换只能是选项或
  显式 `MAGPIE_QUOTA_PORT_AUTO=1` / `--port-auto`。
- 库体积：102,732 条流水 + 3402 条采样 ≈ 64 MB（`out/live-db/quota.db`，0600）。
  长期跑要给它留位置；清理只会丢历史区间，不会丢「不可估」的判断。
- key：缺失时不会静默产出空报告——日志给一行提示，网关回 401 并按 `http_401`
  记进本轮错误（不重试成死循环），报告里 `request.errors` 可见；key 不进库、
  不进日志、不进报告，`--key-file` 只在进程内读一次。

## F. v0.2.3 换基线后的新风险面（D-19 / D-20 / D-21 / D-22）

- **滑动判定的残留极限**：判据是「逐对相邻点 + 容差上限取漂移一半 + ≥80% 点对」。
  采样节奏细到与时间戳粒度同量级（<2s）时，读数无法区分固定/滑动，函数返回 false
  并交给导出标记（`start_source=sliding_window`）决定。这是已知极限，不是 bug。
- **`cap_changed` 会撤回 token**：读数上调，或单边跌幅 ≥25 个百分点且 ≥4× 实例中位
  步长、且 token 复核（tokens/Δ < 实例中位速率/3）通过时，该段 token 不计入分母，
  已挂在 flat 结转上的 token 也丢弃。真数据上这会让某些窗口的 ΣT 变小（vendor-a 7d 的
  实例离散带因此变化），但四个 headline 点估计逐位未变。
- **两段判定的第二段是启发式**：token 速率复核能挡住真实爆量（真 5h 线 35 点/1.9h、
  1.3–2.6× 中位速率），但若某个实例只有一条普通边做参照，阈值附近仍可能误判；
  `cap_step_checked` 诊断就是为「检查过但保留」留证。
- **`consistency` 冲突现在会报警**（`consistency_conflict`），但两者同源：冲突是
  诊断，不是证明；`stability` 仍是唯一带区分力的独立检查。
- **`schema /2` 是破坏性重命名**：读 `models[].monthly_interval`、`models[].cross_check`、
  `monthly[].cross_check` 的消费者必须改读新名；旧名只出现在 `meta.deprecated_fields`。
- **完整性证据四档**（`completeness_evidence`）：`count+coverage` / `cursor+coverage` /
  `cursor_only` / `cursor_only_coverage_short`。只有前两档算「覆盖了请求区间」；
  最后一档是降级（`coverage_short`，`complete` 仍为 true），页面顶部会写出来。

## G. v0.2.4 换基线后的新风险面（F1 / F2 / F4 / F5）

- **F1 的字段语义有两处反直觉**：offset 快照的 `tombstones_seen` 恒为 `0`，意思是
  "offset 分页看不见删除"（墓碑只有 keyset 变更流带），**不是**"查过、没有删除"；
  `coverage_short` 在 offset 上恒为 `false`，因为对账过的 `total` 优先于覆盖度。
  下游若把 `0` 读成"确认无删除"，会误判。
- **F2 的 `covered_fraction` 不是完整性结论**：它只由首末行算出，头缺/尾缺不可区分、
  中段空洞不可见。面板与报告文本已明写，但 JSON 里仍是一个 0–1 的数；任何拿它当
  "数据完整度"的人来说会过度解读。
- **F4 的拼接是显式的**：`sample export` 现在没有 `--pin-map` 时只接受"标签就是账号 pin"
  或"provider 下唯一账号"，其余 exit 2。老脚本里 `sample export … ` 若依赖自动通过，
  会在多账号 provider 上失败——这是有意的（宁可不导，也不接到错的账号）。
- **F5 的两侧一致依赖同一个 `cfg` 对象**：独立跑 `sample export` 时若想改阈值，必须
  在两处都传同样的 `--set`（`run` 与 `export`），否则又是两份。`sample run --set`
  现在直接拒绝，不再静默空转。
- **旧快照不会被回填**：v0.2.3 及更早采集的库/快照 `completeness_evidence` 仍是空。
  面板写"旧快照未记录"，含义是"采集时还没有这个字段"，不是"没有证据"；要看四档请删库重采。
- **golden 基线换了 commit**：`PROTO_COMMIT=c5c0feb` / `EXPECT_VERSION=0.2.4`。回滚插件
  代码时这三处（脚本 + provenance + report-python.json）必须一起回滚，否则脚本直接失败。

## H. v0.2.5 换基线后的新风险面（T1：`period` 的时区）

- **网关时区是"必须知道"而不是"可以默认"**：`period` 无偏移、按网关本地时间解析。插件取
  `serverTzOffset`（选项 / `--server-tz-offset` / `MAGPIE_SERVER_TZ`）或 `readAt` 上的偏移；
  两者都没有 → offset 回退 `server_tz_unknown` 拒绝采集。**代价**：一个既没有 keyset 变更流、
  卡片上又没有 `readAt` 偏移的网关，装上 v0.2.5 后采不到流水（v0.2.4 会按 UTC 采，可能对、
  也可能整窗偏 8 小时）。这是有意的失败方向：错窗口比没数据更糟。修法一行：
  `MAGPIE_SERVER_TZ=+08:00`。
- **`readAt` 的偏移被当成网关时区的证据**：只有一次实测支撑（网关 0.1.5559，`readAt` 带
  `+08:00` 且 `period` 按 +08 解析）。若某网关的 `readAt` 盖 UTC 而 `period` 按本地解析，
  本版会按 UTC 格式化 → 行越界 → `range_not_honoured` 中止（不会静默采错），提示里指向
  `--server-tz-offset`。
- **JS 侧 `request.period_bounds` 恒为 `null`**：proto 会解析 `period` 回来与 `range` 对照，
  JS 侧不解析（它由 `range` 推导 `period`，方向相反），没有第二份账可对。所以 `null` 是
  "这侧没做这项检查"，**不是**"检查通过"。跨实现读快照时要按实现区分。
- **`request.tz` 不再是 `'UTC'` 字面量**：不知道时区时是 `null`。任何把 `tz` 当必有字段的
  下游要改；`null` 的含义与 `period_bounds: null` 相同。
- **golden 基线换了 commit**：`PROTO_COMMIT=9740294` / `EXPECT_VERSION=0.2.5`。回滚插件代码时
  这三处（`tools/golden.sh` + `golden/provenance.json` + `golden/report-python.json`）必须
  同版一起回滚，否则脚本直接失败。`golden/fixture_meta.json` 里的 `reference_implementation`
  是记录，不参与判断。
- **报告数字不变不代表修复没生效**：`covered_fraction` 对纯平移不敏感（`(last-first)/span`），
  四个点在 v0.2.5 上逐位相同。判断 T1 是否生效看 `request.tz`、`period_coverage.period_from`
  与 `range.from` 的差（应 ≤60s），以及强制 keyset 时 `rows_outside_period` 是否为 0。

## I. v0.2.6 的新风险面（投递形态 + 端口 + 重试）

**这一版不动估算**：四个 headline 逐位相同，`sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`
（基线仍是 proto `9740294` / v0.2.5）。

- **版本号分叉**：`src/version.js` 拆成 `VERSION`（插件包，0.2.6，`/health.version`）与
  `PROTO_VERSION`（对齐的参考实现，0.2.5，`meta.tool_version`）。任何把 `meta.tool_version`
  当"插件版本"读的下游会看到 0.2.5——这是**对的**：那字段一直表示"对齐的参考实现"，
  golden 的 deep-compare 也把它列在 `SKIP_KEYS` 里。
- **退避重试是常驻的**：端口一直被占时，插件每 60s 试一次并在日志里留一行（前 5 次每次一行，
  之后每 10 次一行）。不会自己放弃，也不会自己换端口——"自愈"针对的是"旧的自己还没退干净"，
  不是"抢别人的端口"。若占用者是长期存在的别的服务，唯一出路是改选项。
- **`portAuto` 会破坏 magpie 的指向**：打开后服务可能在另一个号上，magpie 仍反代选项里的号
  → 页面 502。因此默认关闭，日志/`/health.port_fallback`/面板横幅三处写明换了哪个号。
- **`/health` 多了字段**：`plugin`、`port`、`requested_port`、`port_fallback`、`port_auto`。
  纯增量；`occupant` 探测依赖 `plugin: "magpie-quota"` 这个新字段，旧实例的 `/health` 没有它，
  所以"占用者是另一个 magpie-quota"只对 v0.2.6 起的实例成立，旧实例会被报成
  "a local service that is not magpie-quota"（仍然可操作：要么停它，要么换号）。
- **CSP 的 `frame-ancestors` 放宽到 `wails:`**：只多放行 Wails 的窗口源，其他祖先仍被拒。
  代价是"任何本机 Wails 应用"都能框住这个面板——面板只读、无写操作、无凭据，风险按此评估。
- **`access-control-allow-origin: null`（v0.2.6 新增）**：沙箱 frame 的文档 origin 是 `null`，
  模块脚本与 fetch 都是 CORS 请求，没有这个头就是"200 但脚本被拦"（真机第三条缺陷：改成相对路径后
  仍然白屏，控制台 `from origin 'null' … No 'Access-Control-Allow-Origin'`）。选 `null` 而不是 `*`：
  前者只放行不透明源，后者等于让任意网站能读本地额度报告。副作用：`file://` 页面、别的沙箱 frame
  也能读；内容只有本机额度数字，没有 key。
- **`connect-src`/`script-src` 显式写了 `http://127.0.0.1:<port>`**：直连形态必须这样（沙箱文档是
  不透明源，`'self'` 匹配不上）。副作用：这两个源在 web 形态下仍出现在策略里，
  属于"多放行了自己"——同一个 loopback 服务，没有新暴露面。
- **`page/index.html` 先显示提示再跳转（1.2s）**：桌面窗口里 WebKit 会把"导航到被拒地址"的 frame
  留在旧文档上，所以那段中文提示就是用户看到的状态；`magpie web` 里跳转后是 magpie 自己的英文
  502 外壳（我们改不了 magpie 源码），因此 502 的最终解法是"重试自愈 + 一行改端口"，
  两条都写在提示、日志与 INSTALL 里。
- **`tools/delivery.sh` 依赖 docker 与 `out/live-db`**：没有真库时会以 exit 2 明确报错，不会伪造数据。

## 面板信息架构（v0.2.7）

- **文案是估算器字段的翻译，不是新结论**：`src/humanize.js` 只把 `status` / `reasons` /
  `stability` / `consistency` / 主窗口读数翻成中文句子；不新增、不改写任何数字。没有中文
  词条的新码走一句通用中文（「有 N 项原因还没有中文说明」）。该码与英文原文仍在第 3 层，
  所以"翻译漏了一条"的后果是"少一句话"，不是"数字变了"。
- **`可信` 徽章在真实数据里目前一张都没有**：四个可估账户全部被估算器标为 `reference_only`
  （`rate_unstable` / `normalised`），所以第 1 层现在只有 `参考` 与 `不可估` 两种卡。
  三态里的 `可信` 只由构造样本覆盖（`tools/preview.mjs` 的 `states-*.html` +
  `tests/panel_ui.test.js` 的映射断言）；真机上的可信卡还没有人看过。估算是"数字变可信"
  的唯一来源，不是这次改版。
- **`rate_unstable` / `instance_dispersion` 的上界不可用结论不因此消失**：这些是评审标注
  （`data/caveats.json`），新版把它们收成顶部一行「⚠️ N 个账号暂时不建议拿去横向比较」，并在
  带标注的卡片句子末尾加一句「评审对这张卡另有标注」。数字本身照旧。
- **第 1、2 层禁止原因码是正则断言**（`tests/panel_ui.test.js`：snake_case + 已知状态词）。
  `credits`、`vs`、`M`/`K` 是口径与单位词，按契约保留英文；窗口名（`Month` / `7 days` /
  `5 hours`）在第 1、2 层已翻成「30 天 / 7 天 / 5 小时」，原文只出现在第 3 层。
- **时间按浏览器本地时区显示**（`--tz` 只用于烘预览）。ⓘ 里同时保留 UTC 原始时间戳，所以
  "本地 12:40" 与 "04:40Z" 是同一个瞬间的两种写法，不会互相冒充。
- **第 3 层的 `ΣΔ` / 已用百分比按百分数打印**：旧版把 `sum_delta 0.96` 打成 `9600.0%`、
  已用 `98` 打成 `9800%`（`pyPercent` 又乘了一次 100）。v0.2.7 修的是显示层，报告字段不变。
- **离线预览是快照，不是实时**：`out/preview/panel-<版本>.html` 用 `out/report.json`
  （2026-12-06T04:40Z，102,732 行）烘成；.76 上的服务当前是 104k 行，装上去后页面读自己的
  服务。预览文件只用于过目版式，不应当作数据来源引用。
- **窄屏堆叠由断言与截图双重确认**：`style.css` 的 `@media (max-width: 640px)` 把三列换成
  一列，页面本身不横向滚动（只有表格在自己的框里滚）。headless Chromium 的最小窗口宽是
  500 CSS px，所以 390px 的截图是把面板放进 390px iframe 拍的。

## 周期重置、上一期，与 ×5 口径（v0.2.8 / v0.3.0）

- **周期重置后本期为空是预期行为，不是装坏了**：7 天窗口到点回滚，新实例从 0% 开始，
  读数 `percent=null` / `f=0`，估算器只算当前实例（D-8），于是这张卡变成「不可估」。
  这正是它该做的：上一期的数字属于上一期，不能拿来当本期的月额度。
- **那行灰字是什么、不是什么**：账号在本期没有数字、但上一个**已完成**实例本身有估计时，
  卡底（第 1 层，收起状态就能看到）多一行小灰字
  `上一期约 670.03M（12月11日重置，仅供参考）`。
  - 它**不是**本期数字：主位置仍然写「没有数字」，徽章仍然是「不可估」，`monthly.quota_month`
    仍然是 `null`；灰字取自 `monthly.interval.instance_series` 里那个**非当前**实例的
    `ΣT/ΣΔ × 同一个窗口倍数`，只用于说明"刚才那个数去哪了"。
  - 只有能兑现的上一期才显示：该实例自身的 `n ≥ interval_min_count`、`ΣΔ ≥ interval_sum_delta_floor`，
    即它当初也够格发布数字；否则宁可不显示（见 `src/humanize.js` 的 `previousInstanceOf`）。
  - 没有当前实例名（`current_instance` 为空 / 作用域是 `all_instances`）、或窗口没有月倍数
    （5 小时速率窗口，D-13）时不显示——那两种情况下"上一期"只能靠猜。
  - 本期的数字没被裁掉：`instance_series` 在不可估时仍完整保留（`estimate()` 的 `interval` 块），
    所以**没有新增报告字段**，只加了一层只读的展示逻辑。
- **口径含缓存（D-24，v0.3.0 起）**：`tokens_total = in + out + cache_read + cache_write`
  （`src/config.js` 的 `tokens_basis: 'tokens_total'`，取代 ADR-0001 D-1）。
  **不含 `reasoning`**：magpie 的 `out` 是 `Output - Reasoning`（`internal/usage/ledger.go`），
  reasoning 是 `out` 的子集，旧字段 `tokens_all` 把它又加了一遍，等于重复计数——该字段已撤下，
  登记在 `meta.deprecated_fields`，schema 升到 `magpie-quota.report/3`。`tokens_io` 作为副口径
  仍在报告里（`windows[].tokens_io`、`monthly[].alt_basis`、`--tokens io` 可整体回退）。
  这句话在面板 ⓘ 的「口径」一行和第 3 层 `ΣT` 旁边各写一遍，测试断言含「缓存读取/写入」。
- **换口径的三条后果（必须一起读）**：
  1. **数字放大 16–24 倍**（这份快照：vendor-a 16.1×、vendor-d/acc-2 21.6×、vendor-d/acc-1
     23.4×、vendor-b/acc-1 24.2×；模型级从 5.5× 到 26.4×）。额度没变，是 1% 现在换更多 token。
  2. **跨账号/跨模型的可比性下降**：缓存读取占比是用法属性（写长 prompt、代理复用上下文都会推高），
     同样"每月 X token"在两个账号上不代表同样的工作量。排名没变，但**倍数差**不能读成额度差。
  3. **与网关自己的记账不可相减**：magpie 的 `holds.tokens` 是 `in + out`；报告里
     `magpie_holds_differs` 也只拿 `tokens_io` 去比（对 `tokens_total` 比会每个账号报 20 倍假差）。
  判据（比例门、门槛、离散带、cap 判定）一条没改，但它们是 token 的比值，换口径后个别判决会变：
  vendor-a 的 `rate_unstable` 消失（1.229 → 1.167），vendor-b/acc-1 变成 1.2947（判 conflict）。
- **D-23：7 天额度一律 ×5**（用户裁决，ADR-0002 §4.7）。×5 是换算口径，不是估计量：
  4 周 28 天 + 剩余天数按同一上限再计一期，所以"第 7 天只剩 2 天"不构成缩水理由。
  因此面板第 1/2 层不再出现「7 天速率不能代表整月」这类措辞，改成中性的
  「月总额度 = 7 天额度 × 5（4 周 28 天 + 剩余天数按同一上限再计一期）」；`calendar_equiv`
  （30/7 ≈ 4.29 的自然月等价参考）仍在报告里，但它**不参与**月总额度，也不是 ×5 的替代。
- **`monthly.basis_note` 已按 D-23 / D-24 在两侧同时改写（v0.3.0 清账）**：旧文本
  （"×5 假设 5 个 7 days 窗口同质…误差放大 5 倍"，proto v0.2.5）与 D-23 的"×5 是换算口径
  而非外推"互相矛盾，现在两侧同一个字符串：7 days 的额度是每窗口上限 → 4 周 28 天 + 余 2 天
  按同一上限再计一期 → ×5；口径含缓存读取/写入、不含 reasoning。它由 `estimate()` 生成，
  golden 逐位比对，所以 Python 与 JS 只能一起改（`--update` 换基线）。

## 单位与显示：T 是 1e12，简写不是第二个数（v0.3.1）

- **尺子**：`M = 1e6` / `B = 1e9` / `T = 1e12`，两位小数；`< 1000` 仍写整数。
  当前四个账号是 `5.44B` / `3.54B` / `977.43M` / `670.03M`——**都在 M 与 B 两级**，
  这一版装上去第一屏与 0.3.0 逐字符相同；`T` 只对 1e12 以上的账户生效
  （例：`1,200,000,000,000 → 1.20T`）。把 `5,440,666,036` 读成 `5.44T` 是差 1000 倍的错，
  任务书初版曾这样写，已由架构师纠正，`tests/units.test.js` 用四个真实值钉住这一条。
- **进位规则**：两位小数进位前先升一级，所以 `999,995,000 → 1.00B`（不是 `1000.00M`），
  任何一级都不会在有更大邻居时印 `1000.00`；最大的 B 是 `999.99B`，最小的 T 是 `1.00T`。
  阶梯顶端是 T，`1e15` 会印 `1000.00T`——月额度到不了，加 P 是显示决策，不当默认值。
- **误差带同尺、顺序不变**：`low` 与 `high` 走同一个格式化函数。级内取整单调，跨级只能
  在 `1.00` 起头、在 `999.99` 收尾，所以四舍五入只会让两端**相遇**（`1.00B – 1.00B`），
  不会**交叉**。`tests/units.test.js` 走过 1000+ 组边界三元组断言 `low ≤ point ≤ high`。
- **简写不吞精度**：报告/合计行里的精确整数 `月额度 5,440,666,036`（0.9.x 起
  精确整数随合计行给出，不再位于「技术细节」折叠，该折叠已删除）。走的是
  `groupedInt`（即 `pyFixed(v, 0)` 的半偶舍入，不是 `Math.round`）。报告里没有
  新增字段——这一行读的就是 `monthly.quota_month*`。
- **与 Python 的文本耦合（唯一新增风险）**：`mqproto` 的 `report.human_tokens` 没有 T 级、
  也没有进位规则，而估算器会把缩写写进自己的字符串（`basis_note`、模型行的
  `pure interval 5.20B/month > account 5.44B`）。当前基线上这类缩写 9 处，全部远离进位边，
  所以 golden 仍 `rtol 0`。**若未来某份快照让这类数字落在进位边上，Python 印 `1000.00B`、
  JS 印 `1.00T`，golden 会失败**——那时正确动作是把同一条规则移植进 `mqproto` 再 `--update`，
  不是改 JS 凑数。`tests/units.test.js` 有一条前置断言：把基线里出现的每个缩写交给
  `humanTokens` 重算，必须逐字复现；它比 golden 更早、更准地指出这件事。

## J. 持续直读的新风险面（D-46 / D-47）

- **节奏由 magpie 决定，不由我们决定**：`kept=0` 在 magpie 内部有 **60 秒缓存下限**
  （`internal/provider/subscription_usage.go:444`：`time.Since(c.at) < time.Minute` 直接返回缓存、
  且不启动供应商读取）。所以 D-47 把缓存下限定在 60 秒；A-17（v0.8 起）在此基础上把生产节奏定为 **65 秒（约 1,329 次/天）** 以避开 TTL 边界，把比 60 秒更短的值
  **夹到 60** 并在 `/health.runtime.sampling.interval_clamped_from` 回显。风险在于「夹紧」
  本身：若将来 magpie 把下限改成其他值而我们没重新对齐，夹紧会静默地多读或少读——所以
  夹紧值和生效值必须同时出现在 `/health`，不能只写一个生效值。
- **请求量仍然是最显著变贵的开关**：`sustainedLive` 打开后每 65 秒一次
  `GET /magpie/quotas?kept=0`，约 **1,329 次/天**（每次覆盖所有账号）。0.5.0 的 8,640 次
  并没有多拿到一行数据。默认关闭（`RUNTIME_DEFAULTS.quota.sustained_live=false`，A-2 不变）；
  生产上是否打开由操作者决定，打开后必须能从 `/health.runtime.sampling.requests_today`
  与页面第一行的「今日直读 N 次」看到自己按下了什么。
- **频率不是精度**：vendor-d 这类供应商只返回整百分点，60 秒直读把「看见变化」的延迟
  从缓存节奏压到 60 秒（**这已经是通过 magpie 的极限**），但量化误差仍是 **±1 点**
  （月窗口约 170 万 token 一跳）。任何把「更频繁」写成「更准」的文案都是缺陷。
  vendor-a（两位小数）与 vendor-e（绝对量）才是实质受益者。
- **429/5xx 的放大风险由谁兜住**：采样器的读数调用显式 `retries: 0`（HTTP 客户端不再自带
  重试），所以一次读数就是一次 GET；失败后的等待完全由采样器的 30s→900s 指数退避决定。
  若将来有人把 `retries` 默认值改回 >0，`requests_today` 会开始少算——`tests/sustained_live.test.js`
  用「网关看到的请求数 == `requests_today`」钉住了这一条。
- **慢网关不补发**：上一轮未返回时下一个 60 秒边界被跳过并记 `skipped_total` /
  `reading_skipped`，不会在网关恢复瞬间打出一串累积请求。代价是慢网关期间的实际节奏
  低于 60 秒（读数本身就慢），这是有意的取舍：宁可少读，不可堆叠。
- **与 burst 的关系**：两个开关同时打开时持续直读优先，`/health.runtime.sampling`
  写 `burst_suppressed_by_sustained=true` 并只发一次 `burst_suppressed` 事件；
  不会出现「窗口内 10 秒、窗口外也 60 秒」这种双重计费。注意 burst 自己的 10 秒直读
  （D-41）同样被 magpie 的 60 秒下限限制着，只是窗口短（60 秒），影响有限。
- **`source` 只有一个来源**：`quota_samples.source` 由请求推导（`kept=1` → `poll`，
  `kept=0` → `live`），`collectCards` 不接受 `source` 入参；旧库里的 `poll` 行仍照常参与
  估算，回滚不需要清理数据。

## K. v0.5.3 四个真机缺陷的修复：验过什么、没验过什么（D-50）

结论先行：B-1/B-2/B-3/B-4 各有**一条合成夹具 + 一条负控**钉住（`tests/epoch_boundary.test.js`，
负控是「把 0.5.2 的规则原样放回来，同一份夹具必须被拒」）。**整套修复没有在 <gateway-host>
上跑过**——本轮明令不碰生产机，所以「真机上第二轮开始变绿」是**推断**，不是观测。

- **B-1（对账）**：合成网关复刻真机形状（窗口起点 = 纪元，`period` 按整分回显、无偏移），
  验到 `total_reported=11 / rows_kept=8 / excluded_before_epoch=3`、`window.reconciled=true`、
  页面无「快照没有对账」；第二个周期走水印捷径（`why=watermark`）仍 `reconciled=true`。
  **没验的是**：真机上那个 21 秒的边界到底有几行（2 还是 3）、以及 magpie 会不会在整分
  以外的时刻切分日志。等式对**任意**行数都成立（它是计数恒等式），但「差多少」只有真机知道。
- **B-2（短尾）**：短尾从抛错改为事实（`window.tail_short{gap_seconds, lag_seconds}`），
  行照常入库；两个硬拒绝保留（日志给回更旧的行、空库短尾 >1 小时）且**先写行再拒**。
  **没验的是**：24 分钟这个滞后是 76 上的观测值，不是 magpie 承诺的上限。若它某天变成 6 小时，
  短尾仍会入库、新鲜度仍会说 `lagging`，但「数据到哪算齐」没有下界可证——这一点只能靠
  `/report` 的 `window.tail_short.log_end` 人工看。
- **B-3（token 口径）**：`epoch.sum_tokens` 现在自带 `sum_tokens_basis='valid_intervals'`，
  并列 `era_tokens_total`（`all_rows_in_store`，与运维手写的那条 `select sum(...) where epoch=1`
  同一表达式）。**没验的是**：`era_tokens_total` 只在测试库里跑过，没在 76 的 1.08 亿 token
  库上跑过（本轮禁止连生产库）；`COALESCE` 防了空值，但**大库上的耗时**未测。
- **B-4（删行）**：删除路径查清了——`c6a89f4`（v0.4.6，D-42）引入 `pruneRows(窗口起点 - 24h)`，
  v0.5.2 把窗口起点钉在纪元后，同一条调用变成「只留纪元前 24 小时」，每轮全量读都会再删一次。
  **现行契约是 A-27 / D-72（v1.4.3）**：0.5.6 / D-55 的「有纪元不删」表已作废；每轮按
  `now - 30 * 86400s` 物理删除四张时序表中更旧的行（有纪元也删），`/health.retention` 只回
  `rule` / `horizon` / `removed` / `at` / `removed_by_table`（旧字段 `pruning_disabled` /
  `horizon_wanted` / `horizon_applied` / `clamped` / `lower_bound` / `kept_before_epoch` 已不存在）。
  **没验的是**：**已经被删的行不会自己回来**；30 天前的历史会持续被清理，要保留只能靠备份。

## L. v0.5.4：F-1 / F-2 验过什么、没验过什么

结论先行：两条缺陷各有一条**可复现的夹具 + 负控**（`tests/epoch_meter.test.js`，
负控是「把 0.5.3 的聚合规则原样放回来 / 把 preview 的旧头部原样放回来，同一份夹具必须变红」）。
两条都**没有在 <gateway-host> 上跑过**——本轮明令不碰生产机，所以「真机第一行会变成
『已累计 0 点 / 需 3 点（4 个账号在积累）』」是**推断**：夹具复刻的是架构师给出的真机形状与
数字，不是这台机器上 `/report` 的字节。拿到真机 `/report` 后换 `tests/fixtures/report-host-0.5.3.json`
即可复核，测试代码不用改。

- **F-1（聚合口径）**：夹具里 `vendor-a/acc-1` 是 `not_estimable`（`amount_window` +
  `primary_window_unusable`）却握着唯一过门槛的一对（28 段 / 5.53 点），四个账号 0 点。
  修后 `epoch = {intervals 0, points 0, accounts 4, accounts_ready 0, accounts_accumulating 4,
  accounts_refused 1, ready false}`，`accounts_ready == counts.accounts_estimable`。
  **没验的是**：真机上 `vendor-a/acc-1` 到底是因为哪个结构性码被拒（`amount_window`？
  `no_quota_card`？别的？）。规则读的是估算器同一个集合 `NEVER_ACCUMULATES`，所以
  码不同不影响结论——用例把八种结构性码逐个换过一遍，聚合都归零。
- **F-1（措辞）**：第一行去掉了「合计」（它现在是**一个账号**的进度，不是求和），
  并加上「（N 个账号在积累）」。整数点不再打印 `.0`。**没验的是**：真机截图的观感——
  布局没改，`tools/preview.mjs` 可以离线烘一份来看（`panel-0.5.4.html`）。
- **F-2（离线预览）**：三种输入各一条用例——`/report` 形状（有数）、`/summary` 形状
  （v0.5.3 会写 `?` / `—` / 0，现在有数）、什么都没有（写「未知」）。**没验的是**：
  架构师当时那份输入究竟是哪一种形状（本版按 `?` + `—` + `0 个账号` 这个组合反推为
  `/summary` 形状，两种形状都已覆盖，所以形状判断错也不影响修复）。
- **回滚**：只改 `report.epoch` 的字段与页面文案，库结构不变。回滚到 0.5.3 后
  「聚合说够、账号说不出」会原样回来；`report_schema` 不变（仍是 `/5`），下游不需要跟着回滚。

## M. 保留策略：D-55 已作废，现行 A-27 / D-72

结论先行：**0.5.6 / D-55 的「有纪元时一行不删」三态表已作废并从代码删除**；当前契约是
A-27 / D-72（v1.4.3）。

- **现行规则**：每轮采集后 `horizon = now - 30 * 86400s`，四张时序表（`usage_rows` /
  `quota_samples` / `credit_samples` / `runs`）中 `t < horizon` 的行物理删除、`t >= horizon`
  保留；`accounts` / `quota_cards` / `meta`、纪元列与 `dataSince` 不动；有纪元也照删（D-54
  三态表作废）。`now` 用该轮自己的时钟，离线/金标回放用 snapshot `as_of`。
- **现行字段**：`/health.retention` 与 `summary.retention` 只有 `rule` / `horizon` / `removed` /
  `at` / `removed_by_table{usage_rows, quota_samples, credit_samples, runs}`（有纪元时可带
  `epoch`）；旧字段 `pruning_disabled` / `horizon_wanted` / `horizon_applied` / `clamped` /
  `lower_bound` / `kept_before_epoch` 已不存在。`removed > 0` 时追加 `retention_prune` 事件。
- **验过的**：`tests/a27_retention.test.js`（store 级四张表 + 周期级 + 离线时钟）与
  `tests/epoch_boundary.test.js`（47 天纪元周期）。A-29 / D-74（v1.4.4）让采集窗口下界与同一
  `now` 对齐：`from = max(dataSince, floorMinute(now - 30d))`，同轮先对账后清理，清理后下一轮
  仍走增量（`tests/a29_window_floor.test.js`）。
- **没验的**：**没碰 <gateway-host>**。30 天清理在本机合成库/受控时钟上验过；真机升级后首个周期会
  删掉 30 天前的旧行，删除不可恢复，只能靠升级前备份。
- **回滚**：A-27 无库结构变化；回滚到 1.4.2 会恢复旧保留行为（不再按 30 天删），已删行不会
  回来；`retention` 记录字段随版本变化，旧版读新记录只看到未知字段。

## N. v0.5.6 追加的两项（QA Q-1 / Q-2）：验过什么、没验过什么

- **Q-1（D-52 #1 的另一半）**：验过的是数据与渲染两层——`tests/epoch.test.js` 用十张卡
  （八张普通 + `vendor-d/acc-1|2` 那组 `snapshot_incomplete`+`history_gap`+`coverage_short`+
  `primary_window_unusable`）过真 `applyEpochGate`，断言十张全 `accumulating`、`reasons` 里没有
  `snapshot_incomplete`、`accounts_refused=0`；`tests/c6_layers.test.js` 的十卡变体扫第 1/2 层，
  既没有 `snapshot_incomplete` 也没有「快照没有对账」。负控是把两处改动（写回位置 + 宽容条件）
  一起还原，**3 条变红**（数据用例两条 + 渲染扫描一条），原始输出在交付回执里。
  **没验的是**：真机（<gateway-host>）的十卡板。本版不碰生产机，十卡形状按 QA 报告给的 reasons
  数组复刻；等真机 `/report` 拿到后可直接把这份 reasons 换进去，用例不用改。
- **Q-2（C-6 的告警路径）**：验过的是「第 2 层中文、原文在第 3 层」加一条扫描变体
  （`an interrupted collection whose last_error carries a code`）；负控两种都跑了——测试里把原文
  塞回第 2 层（必红），以及源码级把 `esc(collection.last_error …)` 原样放回去（同一次跑 **3 条红**）。
  **没验的是**：`last_error` 在真实故障里的全部形状（`summary.errors.join(' | ')` 可能拼多条）。
  第 2 层现在对所有形状都只说中文，所以不会因形状未知而漏码；代价是读的人必须展开 ⓘ 才看到原文。
- **共同风险**：Q-1 的宽容条件让「证书 pending」期间本会显示「不可估」的账号显示「积累中」。
  这个状态最长只有一个采集节奏（≈60 秒），下一次拉取就把证书换成纪元内的；若那一轮采集一直失败，
  证书一直 pending，账号就会一直显示「积累中」——**这是有意的**（数据确实不可用，而不是账号不行），
  退避与失败原因在第二层告警和 ⓘ 里都说清楚。
- **回滚**：仍是纯 JS，无库结构、无迁移。回滚到 0.5.5 后 Q-1/Q-2 会原样回来（十卡里两张写
  「快照没有对账」、中断告警印原文码），数字不受影响。
