# 安装、配置与回滚

> **当前版本：0.9.4（SPEC 4bbe76b）**。下面第 1–6 节的安装/端口/时区/回滚
> 步骤不变；界面自 0.9.x 起已改为「统计明细」，不再有「技术细节 / 技术审计 /
> 原因码 / 术语表」折叠——旧的排障步骤若让你去找这些，按「缺陷误报」处理
> （数据仍在 `/report` JSON 里）。采样节奏为 **65 秒**（不是 1800），纪元
> （`dataSince`）自 0.8.5 上线后保持不变：升级属 **B 类**，必须原样带上
> `dataSince`、不重置纪元。0.9.3 已装到生产 <gateway-host> 并出数；0.9.4 是
> 在已上线版本上的收尾（展示层 + 门禁 + 打包根目录），估算口径与数据库零变化。
> 详见文末「当前版本 0.9.x 速查」一节。

本包是**社区插件**：一个页面（`page/index.html`）+ 一个本地只读服务
（`src/host.mjs`，被 magpie 的 Bun host 加载）。不改 magpie 源码，装/卸只动
magpie 自己的插件状态和本包的数据库目录。

## 前置

- magpie 带插件页面与 `magpie.page.service` 的版本（本文档对位的源码见
  `TEAM_BLUEPRINT`；线上取证用的网关是 `0.1.5559`）。
- Bun（magpie 自带或系统里的 `bun`）。没有 Bun 时可以先用 docker 跑独立服务。
- 网关地址与 key：网关 key 不落盘、不进日志。默认读
  `/root/.pi/agent/magpie.key`（运行时读，权限 600），或用环境变量
  `MAGPIE_GATEWAY_KEY`；loopback 请求不需要 key。

## 装进 magpie

两种方式，任选其一（都不改 magpie 源码、不写 magpie 配置的安全边界之外的东西）：

```sh
# A) 从 GitHub 装（推荐；仓库根目录就是插件包）
magpie plugin add github:tiderjian/magpie-quota
#    也可以先 clone 再装本地目录：
#    git clone https://github.com/tiderjian/magpie-quota.git && magpie plugin add ./magpie-quota

# A2) 本地路径（源码目录；改了代码不用重新打包）
magpie plugin add ./magpie-quota

# B) 打包产物（`bun pm pack`，包内根目录统一为 package/）
#    ./out/magpie-quota-1.4.4.tgz
#    sha256 见产物旁的 magpie-quota-1.4.4.tgz.sha256（打包后由 sha256sum 生成，
#    不写进包内文档：那样每次改文档都会改自己的指纹）
magpie plugin add ./out/magpie-quota-1.4.4.tgz
sha256sum -c ./out/magpie-quota-1.4.4.tgz.sha256

# 2) 在 Settings → Plugins 里把它打开（或 magpie plugin on magpie-quota）
#    打开后侧栏 Plugins 组多出「订阅额度」页面。

# 3) 可选：改服务端口（默认 3497）。page.service.option = "port"
#    只有在 3497 被占、或者你要把它挪开时才需要；见下面「端口」一节。
magpie plugin options magpie-quota '{"port": 3501}'
```

包内只有 `src/`、`page/`、`data/caveats.json`、`docs/`、`README.md`、`package.json`
（`package.json` 的 `files` 字段限定）；不含 `fixture/`（23 MB）、`golden/`、`out/`、
`tests/`，也不含任何 key 或数据库。

## 端口：默认 3497，被占时怎么改（v0.2.6）

服务端口由 `package.json` 的 `magpie.page.service` 决定，`option: "port"` 表示 magpie 允许
用插件选项覆盖它。**两侧必须同一个号**：magpie 的页面服务按「选项 → 清单默认值」的顺序算端口
（`plugin.ServiceSpec.ServicePort`），然后把 `_magpie/service/` 反代到 `127.0.0.1:<那一个>`。

| 版本 | 默认端口 | 说明 |
| --- | --- | --- |
| ≤ 0.2.5 | 3477 | 真机 <gateway-host> 上已被社区插件 `@magpie-community/page-model-quota` 占用：插件装上了、页面打不开、**没有任何明确报错**，只能手工 `ss -ltn` 才发现 |
| 0.2.6 | **3497** | 避开 3477 / 3495 这类已被占用的号 |

### 被占时你会看到什么

启动时先 bind，失败不会等到 magpie 反代 502 才暴露。日志（magpie 的插件输出 / `docker logs`）
会有一行原文：

```
[quota] port 3497 busy: set the plugin option {"port": 3500} —— see docs/INSTALL.md
[quota]   fix: magpie plugin options magpie-quota '{"port": 3500}'
[quota]   check: ss -ltnp 'sport = :3497'
[quota] port 3497: occupant: another magpie-quota service on that port (v0.2.5) — an older version is still running; stop it or move this one
[quota]   not moving on its own: magpie's page service points at the port option, so a port it does not name is a page it cannot reach (docs/INSTALL.md); MAGPIE_QUOTA_PORT_AUTO=1 / --port-auto opts into a move
[quota]   the plugin itself stays up (collecting) and keeps trying: retry in 1s, then 2s/4s/8s/16s/30s/60s — no magpie restart needed if the port frees
```

`{"port": 3500}` 里的数字是**探测到的空闲端口**（探不到时保留 `<free>` 占位）。页面侧同样给
人话：门页（`page/index.html`）第一帧就写出「端口被占就换一个 + 那行命令 + 怎么看谁占着」，
面板在 `/health` 拿不到时显示同样内容（`src/unavailable.js`），不会只转圈或留白。

### 两种改法（任选其一，都是官方开关，不改代码）

```sh
# A) 一行命令（推荐；改完在 magpie 里重开这个页面）
magpie plugin options magpie-quota '{"port": 3500}'

# B) 界面路径：Settings → Plugins → 找到 magpie-quota → 它的选项里的 port
#    填 3500 → 保存（页面级选项，magpie 不需要重启）
```

改完核对：`curl -s http://127.0.0.1:3500/health` 返回 200，且 `port` 与 `requested_port` 都是 3500。

### 为什么默认**不**自动换端口

自动换端口会让 magpie 的页面服务指错端口：它只认选项里的那个号，服务跑到别的号上，它反代的
仍然是旧号 → 502。所以默认行为是「诊断 + 退避重试」，不是「悄悄换」。确实需要时用显式开关：

```sh
# 打开（插件宿主里）：选项之外再给一个环境变量
MAGPIE_QUOTA_PORT_AUTO=1 magpie web
# 独立运行时：--port-auto
bun src/cli.mjs serve --port 3497 --port-auto
```

换端口时**日志、`/health`（`port_fallback: true` 与两个号）、面板顶部横幅**三处都会写明换了哪个号
以及要把选项改成什么，不会有静默换。

### 服务起不来会自己重试（真机 502 的修法）

v0.2.5 的真机日志：

```
15:59:17 plugin: [quota] service failed to start: Failed to start server. Is port 3510 in use?
```

宿主重启时旧实例还占着 3510，新实例 bind 失败就**永久放弃**：magpie 每次反代都
`dial tcp 127.0.0.1:3510: connect: connection refused`，页面一直显示 magpie 的英文外壳
`The plugin's service isn't answering yet. Trying again…`，只能 `magpie plugin off/on` 人工救。

v0.2.6 起：bind 失败只诊断一次，然后**退避重试 1s → 2s → 4s → 8s → 16s → 30s → 60s（之后每 60s 一次）**，
期间插件本身继续采集；端口一旦空出来就自己接上，日志写
`service is up on http://127.0.0.1:<port> (attempt N, the port the option names)`。
旧的自己（同一插件重启）通常 1–2 次尝试内就让出端口。

**遇到 502 的最短恢复动作**：先刷新一次（重试循环 1–2 秒就能接上）；仍然 502 说明端口被
别的程序长期占着，一行命令换端口即可：

```sh
magpie plugin options magpie-quota '{"port": 3500}'
# 还是不行：让占着端口的旧实例退出（magpie plugin off/on magpie-quota，或结束那个进程）
```

```sh
# 占用者是谁（日志里的 occupant 行也会说）
ss -ltnp 'sport = :3497'
```

**只读与副作用边界（安装前应确认的就是这几条）**

- 只发 `GET /magpie/*`：`/magpie/accounts`、`/magpie/quotas?kept=1`、
  `/magpie/quotas/history`、`/magpie/usage/requests`（keyset 游标）。没有 POST/PUT/DELETE，
  不改 magpie 配置，不建表、不留后门。
- 数据只落在插件自己的目录（默认 `~/.magpie-quota`，或 `--db` 指定；目录 0700、库 0600）。
- key 只在进程内读一次，不写库、不进日志、不进报告、不进 fixture。
- 卸载即回滚：`magpie plugin rm magpie-quota` 撤销页面与服务；数据库目录可留可删。

## 网关时区（v0.2.5 起必查）

`/magpie/usage/requests` 的 `period` 是**网关本地墙钟**、分钟精度、无偏移，网关按它自己的
时区解析。默认自动取网关 `readAt` 上盖的偏移（实测 +08:00）；取不到就**必须**显式给：

```sh
# 任一：CLI 选项 / 环境变量（插件宿主里没有 CLI 参数时用这个）
bun src/cli.mjs serve --server-tz-offset +08:00
MAGPIE_SERVER_TZ=+08:00 magpie web
```

两者都没有时，offset 回退会以 `server_tz_unknown` 拒绝采集（**不会**按 UTC 猜），
面板的 recent errors 里能看到这一条。keyset 模式不受影响（它不发 `period`）。
判据：`GET /report` 里 `meta.request.tz` 应为 `UTC+08:00` 而不是 `null`/`UTC`。

## 生产默认值（v0.2.3 起，v0.2.5 只加时区要求）

| 项 | 默认 | 为什么 |
| --- | --- | --- |
| 流水增量采集 | 900s 一轮，只读账本尾部（最新行往前 2h 重叠） | 空库/发现缺口才读整个窗口；稳态每轮 1–2 页 |
| 单轮分页上限 | 自适应 `ceil(total/limit)+3` 页，硬顶 400 页 | 到顶记 `truncated`，已抓到的行写库，下一轮从停下的 offset 续读（`usage.pending`，1 小时内有效） |
| 额度读取 | `?kept=1`（magpie 缓存，v0.4.1 起**所有**读取路径都是它） | 一次请求覆盖全部账号，**不问供应商**；只有显式 `--live` / `liveByDefault` 才真读供应商 |
| 用量分页 | `offset`（v0.4.0 起；`auto` 需 period 回显+total，`keyset` 才用游标） | 网关 keyset 没有 total、有头缺口，`offset` 才能与 `total` 对账 |
| live 真读供应商 | 默认关闭；开启后 ≥600s 一次（burst 窗口外专用） | 不足间隔自动回退缓存并记 `live_throttled`；窗口内不套这条下限（否则 10s 节奏会被悄悄拉成 10 分钟） |
| 抓边 burst（忙时直读） | 默认关闭；打开后窗口 60s 内每 10s 直读一次（12 次/时） | D-41：窗口外一律 `kept=1`，`live_by_default` 仍为 false；关闭时每次变化只记 `burst_disabled` |
| 持续直读供应商（v0.5.1，D-46/D-47；A-17 自 v0.8 起节奏改为 65s） | **默认关闭**；打开后每 **65s** 一次 `?kept=0`（≈1,329 次/天） | 操作者显式选项 `sustainedLive: true` / `--sustained-live`；**60 秒是 magpie 的缓存下限（D-47）**——`kept=0` 在 60 秒内仍由 magpie 自己的缓存回答，更短的间隔拿不到更新的数（0.5.0 的 10s = 6 次读同一份缓存）。间隔被设成 <60s 会**夹到 60**（不报错）并在 `/health.runtime.sampling.interval_clamped_from` 回显被设的值；样本 `source=live`；429/5xx 退避 30s→900s 并标 `degraded`；与 burst 同开时持续直读优先 |
| 限流 | 每账号 120 请求/小时（持续直读模式下仍标 `hourly_cap_applies=false`） | 一次 GET 覆盖全部账号，所以全局上限=每账号上限；超限退避 + `budget_exhausted` 事件。持续直读在 65s 节奏下约 55 次/小时，本来就在 120 之内，所以这个上限从未真正拦住它；**安全阀是 429/5xx 退避**（30s→900s，永不停止） |

对应实现：`src/config.js` 的 `RUNTIME_DEFAULTS`、`src/sampler.js` 的 `plan()`、
`src/collect.js` 的首跑/稳态分页上限。

## 安装演练单

**装之前确认**

1. magpie 版本带 `page.service`（线上取证 0.1.5559）；`bun --version` 可用。
2. 端口 3497（或你配的端口）未被占用：`ss -ltnp 'sport = :3497'`；被占就先读上面「端口」一节，被占时日志里那句话已经给了空闲端口。`curl -s http://127.0.0.1:3497/health` 应 200。
3. 网关可达且 key 可读：`ls -l /root/.pi/agent/magpie.key`（600）。
4. 只读自检（不发请求，只看计划）：
   ```sh
   bun src/cli.mjs sample --duration 60
   ```
   sample 本来就是 dry run（不发请求、不写库），所以命令里**不需要** `--dry-run`；带上去
   反而会被拒（exit 3，见下一条）。应看到 `burst_enabled: false`、`idle_interval_seconds: 900`、
   `max_requests_per_hour: 120`、`live_vendor_reads: false`。

   同一命令加 `--sustained-live`（v0.5.1，D-46/D-47）应变成 `live_policy: "sustained"`、
   `sustained_interval_seconds: 65`、`sustained_requests_per_day: 1329`、
   `endpoint: "GET <gateway>/v1/magpie/quotas?kept=0 …"`、
   `budget.hourly_cap_applies: false`——计划里写明了这一天要问 1,329 次
   （**60 秒是 magpie 的缓存下限，D-47；65 秒是 A-17 选定的生产节奏，10 秒的 8,640 次是拿不到新数据的空转**），
   装之前就该看见这个数字。

   **开关不接受取值**（D-39 #1，v0.4.5）：`--dry-run 5`、`--dry-run=5`、`--live 5` 这类写法
   一律 exit 3 并打印正确写法——`collect --dry-run` 就是一轮预演，想吃多个采样周期用
   `sample --duration <seconds>`。0.4.4 里 `collect --dry-run 5` 会真的发 5 个请求并写库
   （带 `--live` 时其中一个还是供应商额度读取），这是本次要修的那个语义突变。
5. 装的是哪个产物，记下 sha256：
   `sha256sum -c /mnt/www/magpie-quota/plugin/out/magpie-quota-0.9.4.tgz.sha256`（与交付说明里给的值一致）。

**装之后验证（6 条，逐条有命令；第 6 条只在你打开了 `sustainedLive` 时做）**

1. **页面出现**：侧栏 Plugins →「订阅额度」，点开是面板（不是 502 重试页）。
   桌面窗口也可直接开 `http://127.0.0.1:3497/`；`magpie web` 下走
   `_magpie/service/` 反代。期望：看到账号卡片和「这份数据能证明什么」一栏。
   **两种投递形态都要各验一次**，见下面「两种投递形态的验收」。
2. **`/health` 活着**：
   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3497/health   # => 200
   curl -s http://127.0.0.1:3497/health                                    # 版本/端口/库路径/port_fallback
   ```
3. **`/summary` 有数**（不是空库）：
   ```sh
   curl -s http://127.0.0.1:3497/summary | head -c 400
   ```
   期望：`accounts` 条数 > 0，且至少一个账号 `status=ok`（首次采集可能需要等一个
   900s 周期，或手动 `bun src/cli.mjs collect --base …`）。全部 `no_quota_card`
   表示额度卡没读到，**不是"额度是 0"**。
4. **证据等级不是 unknown**（v0.2.4 的重点，QA F1）+ **时区有声明**（v0.2.5，T1）：
   ```sh
   curl -s http://127.0.0.1:3497/report | python3 -c 'import json,sys
   r = json.load(sys.stdin); r = r.get("report", r); q = r["meta"]["request"]
   print(q.get("pagination"), q.get("completeness_evidence"),
         q.get("tz"), (q.get("period_coverage") or {}).get("covered_fraction"))'
   ```
   期望：`keyset` 或 `offset` + **`count+coverage`**（无 total 的 keyset 是
   `cursor+coverage`），**不是 `None`**；`tz` 是 `UTC+08:00` 这类真实偏移（`None` 表示
   还没采到卡片的 `readAt`，offset 回退会以 `server_tz_unknown` 拒绝，见上节）。若
   `completeness_evidence` 打印 `None`：这份库是 v0.2.3 或更早采集的，删库重采一次即可
   （面板会写「旧快照未记录 completeness_evidence」——那是"采集时还没有这个字段"，
   不是"没有证据"）。
   注意：`covered_fraction` 只说明首末行之间的距离，**分不清缺口在头还是在尾，
   也看不到中段空洞**（F2 已知限制，见 README「已知限制」）。
5. **日志无错**：进程输出无 `cycle failed`；插件数据目录 `events.jsonl` 无连续
   `error`；不应出现 `401`（key 没读到）或反复 `budget_exhausted`（节奏配错）。
6. **（只在打开了 `sustainedLive` 时）直读真的在跑**（v0.5.1，D-46/D-47）：
   ```sh
   curl -s http://127.0.0.1:3497/health | python3 -c 'import json,sys
   s = json.load(sys.stdin)["runtime"]["sampling"]
   print(s["mode"], s["live_mode"], s["interval_seconds"], s["last_read"],
         s["requests_today"], s["interval_clamped_from"], s["degraded"],
         s["degraded_reason"], s["next_retry_at"])'
   ```
   期望 `live sustained 65` + `last_read.kept=False, source=live`，`requests_today` **每 65 秒 +1**
   （两分钟约 +2，不是 +12），`interval_clamped_from=None`，`degraded=False`。
   页面第 3 层应写「直读供应商，每 65 秒（60 秒是 magpie 的缓存下限，更短拿不到更新的数）」
   和「今日直读 N 次」。若 `interval_clamped_from` 不是 `None`：说明有人把间隔设成了
   低于 60 秒缓存下限的值，实际按 60 秒跑（值本身不会生效，只作为证据回显）。
   若 `degraded=True`：这是安全阀，看 `degraded_reason`（`rate_limited` / `server_error`）和
   `next_retry_at`；期间**不会**写样本、也不会拿缓存冒充 live，退避 30s→900s 自己恢复。
   没开开关却在这里看到 `live`：是缺陷，按 `tests/kept_default.test.js` 的断言查。

## v0.5.4：两个「数字与句子对不上」的修复（F-1 / F-2）

0.5.3 装到真机后，四个阻断都能实满；剩下的是**文案健与数字对不上**。升级只需换包，
库结构不变、不需要迁移，也不碰 `docs/` 仓。

### F-1（缺陷）第一行说「都还不能估」，却说「已累计 5.5 点 / 需 3 点」

- **症状**：页面第一行是「5 个账号，都还不能估 · 纪元 12月7日 09:42（4.7 小时前）开始，
  合计已累计 5.5 点 / 每账号需 3 点」；`/report` 里 `epoch.ready=true`、
  `epoch.accounts_ready=1`，而 `counts.accounts_estimable=0`。
- **原因**：纪元聚合把每个账号的有效区间对都算进去了。那 28 段 / 5.53 点来自
  `vendor-a/acc-1`——一个没有月份窗口、自己卡上写着「不可估」的账号。进度条指着它，
  用户读到的是「够了却不出数」。
- **修法**：聚合只统**结构上能出月额度**的账号（`ok` / `accumulating`）。被结构原因拒绝的
  （`amount_window` / `no_quota_card` / `sliding_window` / `window_failed` …）记入
  `accounts_refused`，自己的原因仍写在卡上。`accounts_ready` 与
  `counts.accounts_estimable` **用同一个表达式**（手里真有月额度的账号数），
  `ready` = 至少一个账号有数——三者不可能再自相矛盾。第一行去掉会读成求和的
  「合计」，改成「已累计 0 点 / 需 3 点（4 个账号在积累）」。
- **验证**：
  ```
  curl -s localhost:3497/report | python3 -c 'import json,sys; r=json.load(sys.stdin)["report"]; \
    e=r["epoch"]; print(e["intervals"], e["points"], e["accounts"], e["accounts_ready"], \
    e["accounts_accumulating"], e["accounts_refused"], e["ready"], r["meta"]["counts"]["accounts_estimable"])'
  ```
  真机预期：`0 0 4 0 4 1 False 0`（vendor-a 不进聚合；四个账号仍在积累）。页面第一行：
  「5 个账号，都还不能估 · 纪元 12月7日 09:42（4.7 小时前）开始，已累计 0 点 / 需 3 点（4 个账号在积累）」。
  若 `accounts_ready` 与 `accounts_estimable` 不等：是缺陷（`epoch_ready_disagrees_with_status`
  诊断会同时出现在 `report.diagnostics`）。

### F-2（缺陷）离线预览头部失效

- **症状**：`bun tools/preview.mjs --report <一份 /summary 形状的 JSON>` 生成的页面写
  「采样时刻 —，? 行，0 个账号」。不影响线上，但评审截图靠它。
- **原因**：头部只从 `report.meta` 取 `collected_at` / `counts.rows` / `counts.accounts`；
  `/summary` 把这三个放在顶层。
- **修法**：两种形状都读；真取不到就写「未知」「行数未知」「账号数未知」——不再出现 `?`，
  也不把「没人记过行数」写成 0。
- **验证**：`bun tools/preview.mjs --report out/report.json --out out/preview` 后看 HTML 顶部一行，
  应有真采样时刻与行数；故意造一份没有 counts 的 JSON，应写「未知」。

### 升级与回滚

```
magpie plugin install magpie-quota-0.5.4.tgz
# 回滚
magpie plugin install magpie-quota-0.5.3.tgz
```

库结构没有变化，回滚不影响数据；回滚后 F-1 的「聚合说够、账号说不出」会重新出现。

## v0.5.3：四个真机缺陷的修复（先升到这个版本，再看数字）

0.5.2 装到真机后暴露四个缺陷，其中两个是阻断级。升级只需换插件包，库结构不变、不需要迁移。

### B-1（阻断）页面红条「快照没有对账」，全站数字被抑制

- **症状**：`/report` 的 `meta.request` 里 `window.reconciled=false`、`rows_kept=982`、
  `total_reported=984`，差值恰好 2–3，而且**每一轮都一样**；页面顶部一条红条
  「快照没有对账：所有数字都被抑制」。
- **原因**：`period` 是整分精度、无偏移。窗口起点是纪元 `01:42:21Z`，网关实际从
  `01:42:00Z` 开始数，那 21 秒里的行进了 `total_reported`，却因早于纪元被过滤掉。
  窗口起点又被钉在纪元，所以永远差这几行、永远不自愈。
- **修法**：窗口起点按 `period` 刻度对齐，早于纪元但被数进去的行显式记账
  `excluded_before_epoch`，等式 `rows_kept + excluded_before_epoch (+deduped) == total_reported`。
- **验证**：升级后 `curl -s localhost:3497/report | python3 -m json.tool | grep -E
  '"excluded_before_epoch"|"reconciled"'`，应看到 `reconciled: true` 与一个小的
  `excluded_before_epoch`；页面上没有红条，`meta.snapshot_complete` 是 `true`。

### B-2（阻断）`runs` 连续 `ok=0`：`range_not_reached`

- **症状**：`/health.last_cycle.detail` 里
  `range_not_reached — asked up to ...04:48:00Z, the log ends at ...04:24:00.4Z`，
  采集看起来断断续续，行也没有进展。
- **原因**：magpie 的 usage 日志天然滞后约 24 分钟，"请求到 now"永远到不了。
- **修法**：短尾降级为事实：`window.tail_short{gap_seconds, lag_seconds}`、新鲜度 `lagging`、
  行照常入库、窗口照常认证。仍有两个硬拒绝，且**都是先写行再拒**（不再掉数据）：
  日志给回比库里更旧的行（写错时区的签名 `answered_before_the_store`）、空库上短尾超过 1 小时
  （没有历史可证明确实是滞后）。
- **验证**：`curl -s localhost:3497/health | python3 -m json.tool | grep -A4 tail_short`；
  `sqlite3 <db> "select ok, detail from runs order by started_us desc limit 5"` 不再是清一色 0。

### B-3（口径）`epoch.sum_tokens` 与库内不符

- **症状**：报告 `epoch.sum_tokens=583,857`，而
  `select sum(in_+out_+cache_read+cache_write) from usage_rows where epoch=1` 是 108,941,801。
- **原因**：`sum_tokens` 数的是**落在有效区间里的行**（估算就靠这些区间），不是整个纪元。
- **修法**：字段名不动，加 `sum_tokens_basis="valid_intervals"`；另给库口径
  `era_tokens_total` / `era_tokens_io` / `era_rows`（`era_tokens_basis="all_rows_in_store"`）。
  两个数不相等是对的 —— 它们数的不是同一批行。
- **验证**：`/report` 的 `epoch` 里四个新字段都在；`era_tokens_total` 与上面那条 SQL 一致
  （口径允许 `NULL` 缓存列按 0 计：`COALESCE(cache_read,0)`）。

### B-4（合规）纪元前数据只剩 24 小时

- **症状**：`epoch=0` 只剩 8,781 行（12-06 01:42 → 12-07 01:42），原 45 天 108,373 行没了。
- **原因**：0.4.6 引入的保留策略 `pruneRows(认证窗口起点 - 24h)`（`src/collect.js`，提交
  `c6a89f4`）；0.5.2 把窗口起点钉在纪元之后，同一条调用就变成「只留纪元前 24 小时」。
- **修法（现行口径，A-27 / D-72，v1.4.3）**：0.5.6 / D-55 的「有纪元时一行不删」字段表已作废。
  现在每轮采集后按 `horizon = now - 30 * 86400s` 清理四张时序表（`usage_rows` / `quota_samples` /
  `credit_samples` / `runs`）中 `t < horizon` 的行，有纪元也照删；`accounts` / `quota_cards` / `meta`
  不动，纪元列与 `dataSince` 不动。`/health.retention` 现行字段只有 `rule` / `horizon` / `removed` /
  `at` / `removed_by_table`（有纪元时可带 `epoch`）；旧字段 `pruning_disabled` / `horizon_wanted` /
  `horizon_applied` / `clamped` / `lower_bound` / `kept_before_epoch` 已不存在。
  `removed > 0` 时向 `events.jsonl` 追加一条 `retention_prune`。
- **注意**：**已经被删的行不会自己回来**。要恢复旧历史只能从 76 上此前的库备份恢复（本版不碰真机，
  也不做迁移）。30 天前的数据现在按 A-27 持续清理，不再为纪元保留。

### 升级与回滚

```
magpie plugin install magpie-quota-0.5.3.tgz
# 回滚
magpie plugin install magpie-quota-0.5.2.tgz
```
库结构没有变化（0.5.2 加的 `epoch` 列照旧），回滚不影响数据；回滚后 B-1/B-2 会重新出现。

## v0.5.2：数据纪元（`dataSince`）—— 只算 0.5.1 上线之后的数据

### 它是什么

一句话：**老数据不参与估算。** 纪元（epoch）是 `2026-12-07T01:42:21Z`
—— 0.5.1 在真机上装好并打开持续直读的那一刻。此后只有这个时刻之后的读数、流水和
额度卡能进估算；之前的数据带 `epoch = 0` 留在库里做对照（不迁移；按 A-27 / D-72 的
30 天保留，超过 30 天的采集行会被物理清理）。

- 插件选项：`{"dataSince": "2026-12-07T01:42:21Z"}`（默认就是它，**不需要填**）。
- 命令行：`bun src/cli.mjs estimate --snapshot ... --data-since 2026-12-07T01:42:21Z`。
- 想重开纪元（例如换到一台新网关）就填一个更晚的时刻：所有行会被重新打标
  （`epoch = 0/1`），这一步只 UPDATE 不删行；30 天前的采集行仍按 A-27 / D-72 保留清理。

### 为什么（用户裁决）

0.5.1 之前的历史里混着不同口径、不同网关、不同采样节奏的数据（含缓存读、含
`tokens_all` 时代的口径）。用它们算"这个月的额度"等于把旧世界搬进新世界。裁决是
「不使用过期的历史数据，以 0.5.1 上线后的数据开始算」，所以纪元是一个**时间戳**，
不是一个"最近 N 天"的滑动窗——滑动窗会在每次重启后悄悄往前爬，把正在攒的数据丢掉。

### 你会看到什么（这是本版最重要的部分）

**纪元没攒够之前，没有数字。** 门槛是**两样都够**才出数：

- 有效区间段 **≥ 3 个**（能看出速率是否稳定，少于 3 段说明不了）；
- 占用累计 **≥ 3 个百分点**（分离真实一步与供应商自己的整数舍入：1 个点的序列
  分不出 1.4 和 1.5）。

不够的时候，账号卡写**「积累中」**，并写出进度（「区间 2/3、占用 1.9/3 点」），
**绝不写 0、绝不拿旧数顶替**。页面第一行写纪元开始时间与已过去多久。

| 状态 | 意思 | 例子 |
| --- | --- | --- |
| **积累中** | 纪元还没攒够，等数据就行 | 刚开机 5 分钟；`vendor-d` 的 Month 一整晚不动 |
| **不可估** | 等多久都不会有数字 | credits 窗口（`amount_window`）、没有额度卡、5 小时滑动窗口 |
| **参考 / 可信** | 有数字 | 过了门槛 |

两者都是"没有数字"，但不是同一句话：把"等数据"说成"不可估"会让人去找不存在的故障，
把"不可估"说成"积累中"会让人等一个永远不会来的数。

### 装完头几分钟会发生什么（真实顺序）

1. **第一次打开 0.5.2**：库结构加一列（`usage_rows.epoch` / `quota_samples.epoch`），
   并按纪元回填（之后 `epoch = 0/1`）。这一步只 `ALTER TABLE ADD COLUMN` + 两条
   `UPDATE`，不删行；`/health.epoch_store` 给出 `{total, epoch_1, epoch_0, unmarked}`。
2. **第一轮拉取前**：拉取凭证（`total_reported` 对账用的那份计数）还是纪元之前的，
   它数的是估算器不许看的行，所以对不上。此时账号写「积累中」，报告里有
   `epoch_certificate_pending` 一条诊断，说明"下一轮拉取会按纪元窗口重新认证"。
3. **下一轮拉取（持续直读下 ~65 秒）**：请求窗口从纪元开始，`total_reported` 只数
   纪元内的行，对账重新成立。之后就是纯粹"够不够 3 段 / 3 点"的问题。

### 什么时候会有数字（不承诺时间）

门槛是数据量，不是钟点。`vendor-a`、`vendor-b` 两位小数，通常几小时内能动够 3 点；
`vendor-d` 这类整百分点的供应商，Month 窗口 1 点一跳，**可能要更久**，
而 7 天窗口 ×5 会给一条参考带。面板不会因为"等久了"就放宽门槛。

### 选项校验（D-39：坏值不回落默认）

`dataSince` 必须是带 `Z` 的 ISO-8601 UTC 瞬时值。这些**全部按错误退出（exit 3）**，
并且不发任何请求、不写任何样本：`2026-12-07`（哪一天的哪个时区？）、
`2026-12-07T01:42:21`（缺 `Z`）、`2026-12-07T01:42:21+08:00`（带偏移）、`0`、
空串、`default`。报错原文给形状与原因，`/health` 不会替你选一个值。

### 回滚

装回 0.5.1 的包即可：`epoch` 列对旧代码无意义（旧代码只按列名读写自己那几列），
不需要清库；旧数据本来就没被删，删掉插件也不影响 magpie。

## v0.5.1：持续直读供应商（D-46/D-47，默认仍不问供应商）

### 它是什么

一个**显式开关**：打开后每 **65 秒**发一次 `GET /magpie/quotas?kept=0`（真问供应商），
每次读数写 `source=live` 样本。关闭时（默认）一切照旧：只有 `?kept=1` 缓存读，口径为
A-2，`/health.runtime.sampling.mode=cache`。

```sh
# 生产（插件选项；magpie 的选项对象直接透传，SPEC A-7）
magpie plugin options magpie-quota '{"port":3510,"sustainedLive":true}'

# 本地/演练（不开宿主，直接跑采样器）
bun src/cli.mjs sample --no-dry-run --sustained-live --duration 120 --base http://127.0.0.1:8090/v1
```

### 为什么是 60 秒，而不是 10 秒（D-47，真机实测 + 源码）

0.5.0 写的是「每 10 秒」，**在当前路径上不可能得到更新的数据**：

- **源码**：`internal/provider/subscription_usage.go:444` —— `fresh := time.Since(c.at) < time.Minute`。
  一分钟内的 `kept=0` 直接由 magpie 自己的缓存回答，**而且不会启动供应商读取**。
- **实测**：25 秒内连发 12 次 `?kept=0`，四个供应商的 `readAt` 完全不动；隔 80 秒再问才前进。
- **结论**：60 秒是通过 magpie 能达到的最快真实读取节奏；10 秒只是把请求量放大 6 倍。
- **夹紧而不是报错**：间隔被设成 <60 秒时，实际按 60 秒跑，并把被设的值回显在
  `/health.runtime.sampling.interval_clamped_from`（页面第 3 层也会写一句）。
- **抬高是允许的**：`sustainedInterval` 选项可以设成 >60（例如 120），那样就是整个节奏变慢，
  不会被拉回 60。

打开后 `/health.runtime.sampling` 给出这些数（页面第 3 层会写「直读供应商，每 65 秒
（60 秒是 magpie 的缓存下限，更短拿不到更新的数）」和「今日直读 N 次」）：

| 字段 | 含义 |
| --- | --- |
| `mode` / `live_mode` | `live` / `sustained`（burst 窗口模式下是 `live` / `burst`） |
| `interval_seconds` | **60**（持续直读）；缓存模式是 900 |
| `interval_why` | 一句话解释为什么是 60：「60 秒是 magpie 的缓存下限（D-47），更短不会拿到更新的数」 |
| `sustained_interval_floor_seconds` / `interval_clamped_from` | 下限 60 / 被设成更短时的原值（否则 `null`） |
| `last_read.kept` / `last_read.source` | `false` / `live` —— 与实际请求一致，缓存读绝不会标成 live |
| `live_reads` / `live_reads_today` | 成功的直读次数（累计 / 今天，本地日历日） |
| `live_attempts` | 发起过的直读次数（含失败的） |
| `requests_today` / `requests_this_hour` | 采样器今天/这一小时实际发出的 GET 数（每次读数就是一次 GET，HTTP 客户端不再偷偷重试） |
| `skipped_total` / `last_skipped_at` | 上一轮还没返回就到了下一个采样边界（默认 65 秒）：**跳过并计数**，不排队堆请求 |
| `degraded` / `degraded_reason` / `next_retry_at` | 安全阀状态；`rate_limited` = 429，`server_error` = 5xx |

### 量化上限（别把「更频繁」当「更准」）

**65 秒直读降低的是「看见变化的延迟」（magpie 的缓存下限是 60 秒，A-17 选 65 秒避开 TTL 边界），不是「刻度」。**
只有整百分点的供应商（如 `vendor-d`）无论读多快，量化误差仍是 **±1 点**：月窗口里
1 点大约就是 170 万 token 的一跳。`vendor-a` 是两位小数、`vendor-e` 有绝对量（credits/金额），
这两类的精度提升是实质的。把更高频率当成「额度更准」是错误期待，本版的文档和面板都不这么说。

### 代价与安全阀

- **请求量**：65 秒 = **1,329 次/天**（每次覆盖所有账号）。0.5.0 的 10 秒 / 8,640 次并没有多拿到一行数据。
- **429/5xx**：立即进入指数退避（30s → 60s → … → 900s，**永不停止**），`/health` 与页面
  第一行给出原因与下次重试时间；失败期间**不写样本、不用缓存值顶替直读**。
- **慢响应不堆叠**：上一轮请求未返回就跳过本轮（`reading_skipped` 事件 + `skipped_total`），
  绝不会因为网关变慢而在恢复瞬间打出一串补发请求。
- **与 D-41 共存**：`burstSwitch` 仍然保留；两个都开时以持续直读为准
  （`burst_suppressed_by_sustained=true`，事件 `burst_suppressed`），不再开窗口。
- **A-2 不变**：代码默认 `sustained_live=false`。没打开开关却发 `kept=0` 是缺陷；
  `tests/kept_default.test.js` 与 `tests/sustained_live.test.js` 都从请求 URL 上核对。

### 回滚

`magpie plugin options magpie-quota '{"port":3510}'`（去掉 `sustainedLive`）再重启页面即可；
或装回 0.4.7 的包。**没有表结构迁移**：新样本只是 `source` 多了 `live` 这个取值，
旧库照常读；估算器把两种来源合并成一条时间线（同 `at` 去重），所以回滚不会留下需要清理的行。
回滚 0.5.0 也可以（采样节奏退回 10 秒），但那是**拿不到新数据**的 10 秒，不建议。

## v0.4.6：采集改成增量 + 忙时 10 秒直读（装/回滚动作不变，但默认行为变了两处）

升级只需换包：`magpie plugin add /mnt/www/magpie-quota/out/magpie-quota-0.4.6.tgz`
（`sha256sum -c out/magpie-quota-0.4.6.tgz.sha256`），回滚是把 0.4.5 的包重新 `add`。
本版**不动估算**：schema 仍 `magpie-quota.report/4`，`PROTO_VERSION` 仍 `0.4.3.1`，
四个 headline 逐位不变。改的是采集与采样链路（D-41 / D-42）。

### 装之前必须知道的（会改变既有行为）

1. **采集不再每轮重拉整个窗口**。真机 45 天 108,373 行，0.4.5 每轮固定 40 页 = 20,000 行，
   所以每轮都 `pagination_truncated`、周期记错、不写数据；0.2.7 则是
   `budget_exceeded — pull took longer than 300s` 五次后 `stopped_too_many_errors`。
   0.4.6 从库里最新一行往前留 2h 重叠开始读，稳态一轮 1–2 页 + 1 次 `limit=1` 的计数请求。
   装完第一轮仍是全窗口（108,373 行 = 217 页），**可能跨两轮**：这是正常的，库里有数据、
   `usage.pending` 记着 offset，下一轮接着读。日志里会看到
   `usage full page 25/220 rows …` 这样的进度行。
2. **打开 burst 就是打开直读供应商**（D-41）。此前 burst 只读 magpie 缓存；现在窗口内每次
   读数都是 `kept: 0` 直读。用户裁决的节奏：窗口 60 秒、窗口内每 10 秒一次、每小时最多
   12 次窗口（≈72 次直读，仍在 120 请求/小时上限内）。**默认仍然关闭**，
   `live_by_default` 仍为 `false`：不显式打开 `--burst` / `burstSwitch` 就不会有直读。
3. **`/summary` 与 `/health` 各增一个 `freshness` 块**，`/health.runtime` 增 `usage_pull` 与
   `sampling` 两块；页面第一行改成「数据停在 X（N 分钟前）」+「直读供应商中 / 读 magpie
   缓存」。仍无原因码进入第 1/2 层（SPEC C-6）。
4. **新开关名**（有默认值，都有代码读）：`usage.page_margin`、`usage.max_pages_hard`、
   `usage.incremental_overlap_seconds`、`usage.resume_max_age_seconds`、
   `usage.certify_lag_seconds`、`freshness.fresh_within_seconds`、`freshness.stale_after_seconds`。
   库内新增两个 meta 键：`usage.pending`（续采状态）、`usage.window_probe`（计数探针的回显与
   当时库存，用来对账）。**没有表结构迁移**。
5. **对账口径抬到窗口一层**：`request.total_reported` 现在是「认证窗口
   `[window.from, window.to]` 上网关给的计数」，`request.rows_kept` 是库里同区间行数，
   两者相等才 `reconciled_by=distinct`。窗口终点故意停在时钟后 60s 以内（`certify_lag_seconds`），
   这样"拉取途中写进来的行"不会把已对账的计数变成假话；最后 1 分钟的行下一轮进账。
   `request.window` / `request.segment_reconciled_by` / `request.incremental` 是这份证据的入口。

### 回滚到 0.4.5 会怎样

- 数据库文件兼容（无迁移），但 0.4.5 **每轮重新读整个 45 天窗口**：在真机上就是每轮
  `pagination_truncated`、不写数据的那个状态，页面的数字会停住不动。回滚只适合"新版本本身
  起不来"的应急。
- `usage.pending` / `usage.window_probe` 两个 meta 键 0.4.5 不读，留着无害。
- burst 节奏回到 5s / 90s 且**只读缓存**（0.4.5 的 burst 不碰供应商）。
- `/health`、`/summary` 里 0.4.6 新增的块消失，页面第一行回到「数据截至 <报告构建时刻>」——
  也就是看不出数据其实是停住的，这正是本版要修的那件事。

装完自检：`curl -s localhost:3497/health` 应看到 `"version": "0.4.6"`、`"tool_version": "0.4.3.1"`、
`freshness.state`（`fresh` / `lagging` / `stale` / `empty`）与 `runtime.usage_pull.hard_pages: 400`；
`curl -s localhost:3497/summary | grep -A3 freshness`。

## v0.4.5：开关不再接受取值 + 版本对两处可见（安装/回滚动作不变）

升级只需换包：`magpie plugin add /mnt/www/magpie-quota/out/magpie-quota-0.4.6.tgz`
（`sha256sum -c out/magpie-quota-0.4.6.tgz.sha256`），回滚仍是把 0.4.4 的包重新 `add`。
本版**不动估算也不动采样节奏**：四个 headline 逐位不变，schema 仍 `magpie-quota.report/4`。

### 会改变既有命令行为的（D-39 #1，安装前必须知道）

- **布尔开关一律拒绝取值**（exit 3，报错里写正确写法）：`--dry-run 5`、`--dry-run=5`、
  `--live 5`、`--no-live 5`、`--no-dry-run 5`、`--no-burst 5`、`--port-auto 5`、
  `--no-collect 5`、`--live-by-default 5`、`--no-live-by-default 5`、`estimate --json 5`。
  拒绝发生在造 plan 的阶段：零请求、零 db 文件。
- **0.4.4 的语义突变在这里被修掉**：`collect --dry-run 5` 在 0.4.3 是零请求预演，在 0.4.4
  变成真跑一轮（5 个 GET + 写库）；带上 `--live` 时 `GET /magpie/quotas` 还不带 `kept=1`，
  真的读了供应商额度。0.4.5 起同一个命令 exit 3、零请求、不创建数据库文件。
- **唯一例外**：`--burst 5`（开关兼间隔，ADR-0002 D-38 #5 的文档行为）仍然合法，
  裸 `--burst` 是文档里的 5s 节奏。

### 不改变行为、只是终于能读到的（D-39 #2 / N-2）

- `/health.tool_version` 不再恒为 `null`：它是参考实现版本（`0.4.3.1`），与
  `/health.version`（插件 `0.4.5`）并列——两个数字是**故意不同**的，装完请两个都看一眼。
- `golden/provenance.json` 增加 `plugin: {version, commit}`，与已有的 `reference` 并列。
- `serve` 启动摘要里的 `collector.key_sent` 以前恒为 `false`（读的是 `collector._key`，
  key 实际在 `collector.client._key`）；现在带 key 起服务会如实回显 `true`。摘要里仍然
  只有布尔值，没有 key 明文。

### 文档示例修正（N-1）

旧示例 `sample --dry-run --duration 60` 在 0.4.4/0.4.5 下会被拒（sample 本来就是 dry run，
`--dry-run` 不是它的开关），已改成 `sample --duration 60`；「装之前确认」与「手工起服务」
两处的自检命令都改了。

装完自检：`curl -s localhost:3497/health` 应同时看到 `"version": "0.4.5"` 与
`"tool_version": "0.4.3.1"`；`bun src/cli.mjs collect --dry-run 5` 应 exit 3 且不产生
`quota.db`。

## v0.4.4：修 `collect --pagination` 静默失效 + 加结构性守卫（安装/回滚动作不变）

升级只需换包：`magpie plugin add /mnt/www/magpie-quota/out/magpie-quota-0.4.4.tgz`
（`sha256sum -c out/magpie-quota-0.4.4.tgz.sha256`），回滚仍是把 0.4.3 的包重新 `add`。

本版**不动估算也不动采样节奏**：四个 headline 逐位不变，schema 仍 `magpie-quota.report/4`。
改动只在 CLI 参数链路与三处措辞：

- `--pagination offset|keyset|auto` 现在真的决定采集走哪条路（0.4.3 被丢弃，两种模式发的请求
  一模一样），`--dry-run` 打印的是实际会用的模式；未知模式按名字拒绝（exit 3）。
- host 选项 `keyFile` 现在真的被读（0.4.3 允许但忽略）；`--burst 5` 会打开 burst，
  `--burst --no-burst` 这类自相矛盾按名字拒绝；`sample --dry-run` 被显式拒绝（sample 本来就是
  dry run，用 `--no-dry-run` 才写）。
- 单档敏感性失效的裁决编号统一成 **D-36 #1**；「结论相差约 N 倍」改成「点估计中位数之比为
  N 倍」；误差带来源措辞对齐 ADR（发布带 = 统计带 = 实例分位带 ∪ 边界带）。

装完自检：`curl -s localhost:3497/health | grep pagination` 应回显 `offset`（默认）；
带 `--pagination keyset` 起 CLI 时 `/health` 回显 `keyset`，且网关日志里 usage 请求带 `cursor=`。

## v0.4.3：收口版——原因码全中文、死枚举清掉、单档不报极值比（安装/回滚动作不变）

D-35 的收口版，没有新开关、没有 schema 变更（仍是 `magpie-quota.report/4`），也没有新的
数据字段：装新 tgz 覆盖旧包即可，数据库目录不动。这一版只清评审的 5 条 + 把测试超时落进仓库。

1. **原因码一律有中文（C-6 / D-35 #2）**。`model_batch_mix_differs` 在真报告里出现 7 次
   纯英文（都落在卡片的原始 JSON 里），现在它在第 3 层有中文注释；顺手把 **全部** 原因码
   扫了一遍：`render.js` 的 `REASONS_ZH`（第 3 层）与 `humanize.js` 的 `PHRASES`（第 1/2 层）
   都补齐，注册不全由 `tests/reason_codes.test.js` 直接判失败。第 3 层的「原因码原文」
   改成按这张卡**实际出现的全部码**（含模型、窗口、区间、敏感性）逐条列出中文注释，
   所以原始 JSON 不再是"英文孤岛"。没登记的新码不再裸奔，而是写成
   `xxx — 这个码还没有中文说明（属于缺陷，记在 src/render.js 的 REASONS_ZH）`。
2. **死枚举删掉（A-3 / D-35 #3）**。`estimate.js` 里 `period_source === 'client_filtered'`
   的分支删掉了：契约（`docs/CONTRACT.md` §2.2）只有 `vendor_echoed` / `null`，这个端口
   从不产出第三个值，留着它等于让带该值的快照免掉 `rows_kept` 对账。现在任何快照都按同一
   规则对账。
3. **带重叠文案不再预设二元数（B-11 / D-35）**。三个账号互相重叠（A~B、B~C）时，组说明
   原来写"两边的带共享同一段数值"，现在写"这些账号的发布带互相重叠…"，卡片上也改成
   "发布带互相重叠"，不再出现"两边"。
4. **单档不报极值比（D-31 / D-35 #4）**。只有一档窗口长度能给出数字时，
   `sensitivity.ratio_extremes` 现在是 `null`（v0.4.2 会报 vendor-a 1.57 倍、acc-2 2.33 倍，
   那是那一档自己的高低离散，不是方法差异），面板同时隐去两个比值。JS 与 Python 参考
   实现（proto `1e625e5`）一起改，golden 基线随之重钉，`rtol 0`。
5. **测试超时进仓库（D-35 #4）**。`bunfig.toml` 的 `[test] preload` 加载
   `tests/setup.js`，把默认超时设成 30s（bun 1.4.5 的 `[test] timeout` 键会被解析但静默
   忽略，所以走 preload）。**裸跑 `bun test` 就全绿**，不再依赖 `--timeout 30000`。
6. **回滚句改正**。本节、v0.4.2 节与「回滚」一节统一为「回滚到安装前的线上版本
   （备份 `/opt/magpie-quota.bak`）」。

装完要确认：① 四个 headline 逐位不变（5,440,666,036 / 3,544,833,383.783784 /
977,428,979.298595 / 670,031,226.069765）；② 任一张卡的「技术细节」里，「原因码原文」
每条都是 `码 — 中文`，没有裸英文；③ vendor-a / acc-2 的敏感性区块只有 CV，没有「极值比」；
④ `bun test` 不带参数跑一遍全绿。

回滚：**回滚到安装前的线上版本**（备份 `/opt/magpie-quota.bak`）。这一版没有 schema
变更、没有新字段，旧版读这一版的快照/报告不受影响（`ratio_extremes: null` 是旧版也认的
`null`）。

## v0.4.2：敏感性档位受窗口约束、锚点闭合、页面按数值排序（安装/回滚动作不变）

D-32 的收口版，没有新开关、没有 schema 变更（仍是 `magpie-quota.report/4`），
装新 tgz 覆盖旧包即可，数据库目录不动。

1. **敏感性档位只能 ≤ 该窗口长度（D-32 #1）**。`Month`（30 天）→ 1/7/14 天；
   `7 days` → 只 1 天与 7 天；`5 hours` → 整块 `sensitivity` 为 `null`（D-13：5 小时
   读数不折算成月额度，也就没有"换窗口长度"可比）。报告新增 `sensitivity.span_days`，
   面板标题也只列真实在用的档位（vendor-a 显示「换 1 天 / 7 天窗口」，不再出现 14 天）。
2. **锚点闭合，不再有静默丢弃（D-32 #2）**。三档共用同一个锚点集，报告给
   `sensitivity.anchors_total`，每档给 `skipped_insufficient`；必须满足
   `n + skipped_insufficient + crossed_resets == anchors_total`。空档的 `reason` 会区分
   `crosses_reset` / `insufficient_samples` / `crosses_reset_and_insufficient`，
   面板第 3 层同时写出三桶与「当前实例已运行 N 天」——7 天窗口的 7 天档在实例没走满时
   必然整档跨重置，这句话把它和"碰巧跨了一次重置"分开。
3. **页面按数值排序（B-11 / D-32 #3）**。可估卡片按 `quota_month` 降序；发布带重叠的
   账号归同一组，组按组内最大点估计定位、组内保持 pin 序，并在组内每张卡与列表上方
   标「带重叠，不可排序」。没有数字的卡片仍然排在最后。
4. **评级与徽章分开（D-32 #4）**。`sensitivity.grade` 只描述方法差异；徽章由
   `reference_only`（全部判据合成）决定。四个账号全是「参考」是合规结果，
   `grade = ok` 不会让任何一张卡变「可信」——面板第 3 层明写这一句。
5. **`period` 回显留痕（A-3 / D-32 #5）**。offset 拉动本来就逐页核对回显（不等即抛
   `period_not_honoured`），现在把核对过的字符串写进快照与报告：
   `request.period_echoed` + `request.period_source = "vendor_echoed"`。默认路径不再是
   `null`；只有"没向网关问过 period"的 keyset 拉动才是 `null`（含义已在
   `docs/CONTRACT.md` §2.2 写死）。
6. **文档**：`CONTRACT.md` 补齐 `basis_mix`（§2.1）与 `period_echoed`（§2.2），
   不变量 9/10 改写为闭合与排序口径，新增 11（评级≠徽章）与 12（实例年龄）。

装完要确认：① 四个 headline 逐位不变（5,440,666,036 / 3,544,833,383.783784 /
977,428,979.298595 / 670,031,226.069765）；② 列表第一张是 `vendor-d/acc-1`、
最后四张是可估卡片之后的「不可估」；③ vendor-a / vendor-b 的敏感性区块只列 1 天与 7 天，
且 vendor-a 写「只有 1 种窗口长度能给出数字，算不出方法差异」；④ acc-1 卡片写
「锚点闭合 … 65 个锚点」；⑤ 误差带来源一行写「统计带（边界精度 ∪ 实例离散）」+
「5 小时窗口不折算成月额度（D-13）」。

回滚：**回滚到安装前的线上版本**（备份 `/opt/magpie-quota.bak`），不是"上一版 0.4.x"。
数据库与快照格式都不变（这一版多写的 `period_echoed` / `span_days` / `anchors_total` /
`skipped_insufficient` 是加法字段，旧版读旧快照不受影响）。回滚目标与
`docs/VERSIONS.md`、`docs/INSTALL-RUNBOOK.md` 同一口径：装之前线上跑的是哪个版本，就回哪个版本。

## v0.4.1：默认不问供应商、参数真的生效、敏感性从带里搬出来

四个阻断项 + 评审的 8 条非阻断项，安装/回滚动作不变（装新 tgz 覆盖旧包，库目录不动）。

1. **默认路径不再问供应商（A-2）**。`collect` / 服务 / 采样器的每一次额度读取都是
   `GET /magpie/quotas?kept=1`（magpie 缓存）。v0.4.0 把这条写反了：默认发的是不带
   `kept` 的真读，`--live` 反而没作用。现在只有 `--live`（CLI）或
   `liveByDefault: true`（插件选项）才真读供应商，且仍受 `live_interval` 与
   `live_throttled` 限流。
2. **宿主不再丢参数（A-7）**。`magpie plugin options magpie-quota '{...}'` 里的
   `pagination` / `burstSwitch` / `liveByDefault` / `serverTzOffset` 以前在
   `startPlugin` 里被吞掉（只有 `port` 传进去了），现在逐个生效，且**生效值**可从
   `/health` 的 `runtime` 段和报告的 `meta.runtime` 读到：
   ```sh
   curl -s http://127.0.0.1:3497/health | python3 -c 'import json,sys; print(json.load(sys.stdin)["runtime"])'
   # => {'source': 'plugin-host', 'pagination': 'offset', 'server_tz_offset': '+08:00',
   #     'burst_enabled': False, 'live_by_default': False, ...}
   ```
   写错名字（比如 `paginate`）现在**报错并拒绝启动**，不再静默忽略；错误信息里列出
   全部可接受的键。
3. **误差带回到统计带，方法敏感性单列（D-30 / B-8）**。v0.4.0 把三种窗口长度的
   锚点极值并进了 `quota_month_low/high`，acc-1 的带变成 0.79B–9.34B，四个账号里
   四对重叠、排序没有意义。现在：
   - `quota_month_low/high` 是统计带（区间分位带 ∪ 边界带），**不含敏感性**；
     四个账号的半宽回到 0.3% / 12.3% / 7.1% / 6.1%。
   - `monthly[].sensitivity` 新增 `ratio_median`（三档**点估计**的比，acc-1 = 1.19）
     与 `ratio_extremes`（锚点位置的极值比，v0.4.0 那个 11.85 就是它，改名并说明）；
     `cv` 只决定徽章（>0.3 `wide`、>0.6 `very_wide`），不再改带。旧字段
     `band_low` / `band_high` / `ratio` 进 `meta.deprecated_fields`。
   - acc-2 的 `very_wide` 因此消失：那个 9.6B 是跨实例锚点的产物。
4. **跨重置的档作废（B-10）**。敏感性每一档只用**当前窗口实例**的边；锚点回看不早于
   实例起点、且所选边不跨实例，否则该锚点不计并记入 `crossed_resets`；一档全被作废时
   该档 `quota_month: null` + `reason: "crosses_reset"`，**不再拿短档 ×5 冒充**。
   acc-2 只有 6 天边，7/14 天两档现在是 null 而不是换算值。
5. **带重叠就不排序（B-11）**。面板比较的是**带**不是点：任意两张卡的带相交时，卡片上
   写「带重叠，不可排序」，并按账号名排序，不再给"谁更省"的暗示。
6. **字段改名（schema 升到 `magpie-quota.report/4`）**：
   `monthly[].calendar_equiv_value` → `calendar_equiv_mult`（它是个乘数：
   7 天基准是 ×30/7，不是"值"）。旧名在 `meta.deprecated_fields` 里登记。
7. **对账口径写清楚（A-3，实现侧说明）**：`request.reconciled_by` 是
   `distinct`（`rows_kept == total`）还是 `delivered`（`rows_kept + rows_deduped ==
   total`），`completeness_evidence` 给 `count+coverage` 或 `cursor+coverage`；
   `auto` 模式只有拿到 `period` 回显**和** `total` 才敢走 keyset，否则退 `offset`。
   缺 `pagination` 字段的旧快照按 `offset` 读、缺 `reconciled_by` 按 `delivered`
   读（fail-closed，不乐观）。

装完要确认的三件事：① `/health` 的 `runtime.pagination` / `server_tz_offset` 是你配的
值；② 四个 headline 数字逐位不变（5,440,666,036 / 3,544,833,383.783784 /
977,428,979.298595 / 670,031,226.069765），带分别是
`5,425,896,821.875–5,455,435,251.041666`、`3,531,085,362.162162–3,965,585,323.913042`、
`844,502,844.57178–1,085,536,710.765785`、`622,691,302.32558–717,371,151.16279`；
③ 面板上不再出现「换窗口长度结论相差 11.85 倍」这种把位置离散说成结论差异的句子，
而是「相差约 1.2 倍（极值 11.8 倍）」。

回滚：**回滚到安装前的线上版本**（备份 `/opt/magpie-quota.bak`），数据库不动；若那个版本
早于 0.4.1，注意它的报告 schema 是 `/3`，消费方读 `calendar_equiv_value` /
`sensitivity.band_low` 的旧名要一并回滚。

## v0.3.1：数字的写法变了，数字没变，安装/回滚动作不变

只动显示，不动估算：

1. **单位补到 `T`（1e12）**。`165.45M` / `5.44B` / `1.20T` 是同一把尺子的三级；
   两位小数会进位时先升一级再写，所以 **`999,995,000` 写 `1.00B`，不是 `1000.00M`**，
   任何一级都不会在有更大邻居时印 `1000.00`。当前四个账号（5.44B / 3.54B / 977.43M /
   670.03M）都在 M 与 B 两级，**这一版装上去它们一个字符都不会变**；`T` 是给
   万亿量级账户的兜底。
2. **第 3 层多一行精确整数**（`技术细节` → 顶部）：`精确值（未缩写）：月额度
   5,440,666,036 · 误差带 722,378,431 … 3,982,278,712`。第 1/2 层的 `5.44B` 是两位
   小数简写，要整数字段（对表、报表、提 issue）在第 3 层拿。
3. **误差带走同一套单位，且顺序不变**：`low ≤ point ≤ high` 在显示层也成立，
   取整不会把 high 印得比 point 小。

报告字段、`magpie-quota.report/3`、`tool_version`（仍 `0.3.0`）与四个 headline 数字
逐位不变；`sh tools/golden.sh` 仍 `IDENTICAL / rtol 0`，**这一版没有 `--update`**。
升级就是把新 tgz `plugin add` 一遍（旧包会被覆盖，数据库目录不动）；回滚是把
`magpie-quota-0.3.0.tgz` 装回去，无需动库——两版写的是同一份报告 schema。

装完先确认两件事：① 四个能估的账户第一屏还是 `5.44B` / `3.54B` / `977.43M` /
`670.03M`；② 任一张卡点开「技术细节」，第一行是带千分位的整数。

## v0.3.0：口径变了（含缓存），安装/回滚动作不变

**这是 0.2.x 之后第一个会改数字的版本**，也是唯一的破坏性变更（D-24）：月额度从
`tokens_io`（输入 + 输出）改为 `tokens_total`（输入 + 输出 + 缓存读取 + 缓存写入）。
同一份数据上四个数字放大 16–24 倍——**额度没变，是 1% 换的 token 变多了**；报告 schema
升到 `magpie-quota.report/3`，`tool_version` 变成 `0.3.0`。旧口径没删：`windows[].tokens_io`
与 `monthly[].alt_basis` 仍在报告里，面板第 3 层印一行「旧口径（仅输入+输出）」，
`--tokens io` 可整体回退。

v0.2.8 的面板改动（窗口回滚后卡底那行小灰字 `上一期约 670.03M（12月11日重置，仅供参考）`、
按 D-23 撤销 `vendor-b/acc-1` 的「不可比较」标注、7 天额度 ×5 写成换算口径）**随本版
一起发布，没有单独的 0.2.8 包**。安装、五个自检与回滚步骤与 v0.2.7 完全一样；装完先确认四件事：
① 四个能估的账户数字是不是十亿量级（5.44B / 3.54B / 977.43M / 670.03M）；
② ⓘ 的「口径」是不是写「输入 + 输出 + 缓存读取/写入」；③ 第 3 层有没有「旧口径（仅输入+输出）」；
④ 刚重置的卡有没有那行灰字、没有上一期的卡是不是仍然只有一句原因。

回滚：把旧 tgz 装回去即可——但要注意**旧版读不了新报告**（schema `/3` 的字段它不认，
`tokens_all` 已不存在），所以回滚要连数据库里的旧报告一起看，不要在 `/3` 报告上跑 `0.2.x`。
预览：`bun tools/preview.mjs --report out/report.json`（四种状态）与
`bun tools/states.mjs --report out/report-live.json --reset out/report-reset.json`（三张真卡）。

## v0.2.7：只换页面，安装/回滚动作不变

v0.2.7 重排了面板的信息架构（顶栏一行 + ⓒ「关于这份数据」、账号卡三列、点开才是「为什么」、
技术细节折叠），不动估算、端口、投递形态与数据库。所以第 1–6 节的安装、五个自检与回滚步骤
与 v0.2.6 完全一样，唯一变化是页面长相：装完后**先看第一屏是不是一句话 + 十张卡**，
再看点开一张卡是四句中文、点「技术细节」能看到原来的表格与原因码。想先看版式不装也可以：
`bun tools/preview.mjs --report out/report.json` 生成离线预览 HTML。

## 两种投递形态（v0.2.6 起必验）

magpie 把页面交给浏览器的两条路完全不同，面板必须两条都画得出来：

| | ① `magpie web`（浏览器在另一台机器上） | ② 桌面窗口（本机） |
| --- | --- | --- |
| iframe 地址 | `/_magpie/plugin/<token>/_magpie/service/`（`magpie.service` 给的就是它） | `http://127.0.0.1:3497/` |
| 谁转发 | magpie 自己反代（`internal/gui/pageservice.go` 的 `servePageService`）：剥掉前缀、Host 设成 `127.0.0.1:3497`、去掉 cookie、加 `sandbox allow-scripts; frame-ancestors 'self'`，并把我们 CSP 里每个 `'self'` 后面补上反代根（`serviceSelf`） | 没有转发：浏览器直接请求服务 |
| 面板里的地址 | 必须**相对**（`style.css`、`app.js`、`./src/render.js`）；根绝对路径 `/app.js` 会解析到 GUI 的根（3430）→ CORS，整页白 | 同样必须相对（服务根 = 面板根，相对即根） |
| CSP 谁说了算 | 我们的 + magpie 的，两条同时生效；祖先反代后同源 | 只有我们那一条：必须显式列源（沙箱文档是不透明源，`'self'` 谁都匹配不上），且 `frame-ancestors` 要放行窗口自己的源 |

**真机缺陷（v0.2.5，v0.2.6 已修，交付里注明）**：面板里用了根绝对路径，`magpie web` 下浏览器
去取 `http://127.0.0.1:3430/app.js`，被 CORS 拦掉，整页不可用（页面卡在「正在读取本地服务…」）。
现在 `tests/paths.test.js` 会失败，只要 `page/` 或 `src/render.js` 里再出现根绝对路径。

验收（两条各做一次，都要看到数）：

```sh
# ① magpie web：面板在 GUI 的源下面，HTML 里的引用必须是相对的
curl -s "http://<magpie-地址>:<gui 端口>/_magpie/plugin/<token>/_magpie/service/" \
  | grep -E 'href=|src=' | head
#    期望：href="style.css" / href="icon.svg" / src="app.js"（没有前导斜杠）
#    DevTools 里不应出现 http://<gui 端口>/app.js 这种请求

# ② 桌面窗口：直接开服务地址，应看到同样的面板（不是空白、不是浏览器错误页）
curl -s -D- http://127.0.0.1:3497/ | grep -i 'content-security-policy'
#    期望：script-src / connect-src 里显式出现 http://127.0.0.1:3497；
#          frame-ancestors 里出现 wails: 与 http://wails.localhost

# 两种形态的机器可读取证（文档、模块图、CSP、不可达/换端口页面）
sh tools/delivery.sh
```

### 装完怎么确认页面能渲染：三个响应头

沙箱 iframe（`sandbox allow-scripts`，没有 `allow-same-origin`）里，**文档 origin 是 `null`**。
`<script type="module">` 一律按 CORS 取，浏览器会带 `Origin: null`；`fetch()` 同理。
所以面板能不能画出来，取决于三样东西同时到位，少一个就是白屏：

| 头 | 期望值 | 少了的症状 |
| --- | --- | --- |
| `access-control-allow-origin` | **`null`**（不是 `*`，见下） | 控制台 `Access to script … from origin 'null' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present`；app.js 明明 200，页面空白 |
| `content-type` | `text/html`（`/`）、`text/javascript`（`/app.js`、`/src/*.js`）、`application/json`（`/report`、`/health`） | 模块脚本不执行（MIME 不符） |
| `content-security-policy` | `script-src` / `connect-src` / `style-src` 里**显式**有 `http://127.0.0.1:<port>` 与 `http://localhost:<port>`；`frame-ancestors` 有 `wails:` 与 `http://wails.localhost` | 控制台 `Refused to load … because it violates the following Content Security Policy directive`（`'self'` 对不透明源匹配不上）；直连形态下还会被 `frame-ancestors` 挡在窗口外 |

一条命令验完（三条都要 200，且 ACAO 都是 `null`）：

```sh
for p in / /app.js /report; do
  echo "== $p"
  curl -s -D- -o /dev/null "http://127.0.0.1:3497$p" \
    | grep -iE '^(HTTP/|content-type|content-security-policy|access-control-allow-origin|vary)'
done
# 反代形态把前缀带上（浏览器地址栏里的那个）：
curl -s -D- -o /dev/null "http://<magpie-地址>:<gui 端口>/_magpie/plugin/<token>/_magpie/service/app.js" \
  | grep -i 'access-control-allow-origin'
```

机器人可复跑：`sh tools/delivery.sh` 会打印这两种形态 × 三个路径的头，并给
`RESULT: a sandboxed frame can load this` 或 `BLANK PANEL: one of the three headers is missing`。

**为什么是 `null` 而不是 `*`**：`*` 也能让 `Origin: null` 通过，但同时允许**任意网站**的页面在
用户浏览器里读 `/report`（本地额度数字）。写 `null` 只放行"不透明源"（沙箱 iframe、桌面窗口的
frame、`file://` 页面），普通站点的 `Origin` 是它自己的名字，仍然被拒。真要退回 `*`，改
`src/service.js` 的 `CORS_ORIGIN` 一处即可；但那是放宽，请写清理由。

**`frame-ancestors` 为什么放宽**：桌面窗口（Wails v3）的父源是 `wails://localhost`（macOS/Linux）
或 `http://wails.localhost`（Windows），不是我们的 `127.0.0.1:3497`；只写 `'self'` 等于把面板挡在
自己的窗口外（直连形态没有 magpie 那层 `serviceSelf` 改写）。所以写成
`frame-ancestors 'self' wails: http://wails.localhost http://wails.localhost:*`，其余祖先一律拒绝
——本地数字面板不该被随便哪个网页框住。`magpie web` 下的祖先由 magpie 的 `serviceSelf` 补进
`'self'`，这一侧不需要放宽。

**失败时先看**：面板空白/卡在「正在读取本地服务…」→ 看 DevTools 里失败的请求是
`http://<gui 端口>/…`（根绝对路径回来了）还是 `_magpie/service/…`（服务没起）；桌面窗口空白 →
看响应的 `frame-ancestors`（应含 `wails:`）。

**回滚**

```sh
magpie plugin rm magpie-quota                                              # 撤销页面与服务
ss -ltnp 'sport = :3497'                                                   # 期望：空
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3497/health      # 期望：连接失败

# 只删插件自己的数据（历史采样与库）；不动 magpie，也不动网关
rm -rf ~/.magpie-quota                                                     # 或 --db 指的目录
```

确认三件事：侧栏「订阅额度」消失、3497 不再监听、网关侧无需回滚（本插件只发
`GET /magpie/*`，没有 POST/PUT/DELETE）。

换版本：`magpie plugin rm` 后用目标 tgz 重新 `add` 即可；数据目录兼容（新字段是纯增量）。

**回滚目标的口径**：永远是**安装前的线上版本**，而不是"上一版 0.4.x"。装之前先备份：

```sh
cp -a /opt/magpie-quota /opt/magpie-quota.bak    # 装之前的线上版本，回滚就回它
```

`docs/VERSIONS.md`（"现在线上跑的是什么"以它为准）与 `docs/INSTALL-RUNBOOK.md` §4 是同一口径；
本文档早期版本里"回滚装回 0.4.1"那类写法作废。
**代码回滚**时 `golden/report-python.json` + `golden/provenance.json` 与
`tools/golden.sh` 里的 `PROTO_COMMIT`/`EXPECT_VERSION` 必须同版回滚，否则
`sh tools/golden.sh` 会因 `EXPECT_VERSION` 不符直接失败（这是有意的门禁）。

**失败时看哪里**

| 现象 | 先看 |
| --- | --- |
| 页面 502 / 打不开 | 插件日志里 `[quota]` 开头的行：端口被占会打印 `port 3497 busy: …` 与 `retry N`；`/health` 的 `port` 与 `requested_port` 是否和选项一致（`port_fallback: true` 就是换了端口） |
| 页面空白、控制台报 `blocked by CORS policy` | 缺少 `access-control-allow-origin: null`（见上「三个响应头」；`/app.js` 应为 200 且带这个头） |
| 一直显示英文 `The plugin's service isn't answering yet` | 那是 magpie 反代的外壳，不是我们的文案：服务还没 bind 上（看日志 `retry N`），或端口被占。刷新一次通常就好了（退避重试 1–2s 自愈）；一直不好就 `magpie plugin options magpie-quota '{"port": 3500}'` |
| 页面能开但一直「没有数据」 | 采集是否跑过：`/health`、`runs` 表、进程日志 `cycle:` 行；首跑是否还在分页（看进度行） |
| 一直 `401` | key 文件是否存在/可读（600），或 `MAGPIE_GATEWAY_KEY` 是否设置；loopback 不需要 key |
| 数字全是不可估 | `/summary` 的 `reasons`；常见是 `amount_window`（credits 窗口）、`no_quota_card`、`pagination_unverified`（变更流无 total，需 coverage 证据） |
| 页面显示「分页覆盖不足」 | `meta.request.coverage_short` 为真：降级不是拒采，看 `period_coverage.covered_fraction` |

页面行为：沙箱 iframe（`sandbox allow-scripts`、`connect-src 'none'`）里的
`page/index.html` 不画任何东西，只负责跳转：

- `magpie web`：跳到 magpie 给的反向代理地址 `magpie.service`（`_magpie/service/`），
  浏览器里 127.0.0.1 是**观看者**的电脑，所以不能直连服务端口；
- 桌面窗口：跳 `http://127.0.0.1:<port>/`（port 取自 `plugins.json` 的 option，缺省 3497）。

面板本体是 `page/ui.html`，由本包自己的服务提供（`GET /`），因此脚本、
样式、fetch 都是同源，不受 iframe 的 `connect-src 'none'` 限制。

首次打开页面时 magpie 会顺带起本插件的服务（`pageHost`，等 7s）；服务没起好时
magpie 会返回一个 2 秒后重试的 502 页。

## 只需要服务（不装 magpie 插件）

```sh
cd /mnt/www/magpie-quota
docker run --rm -p 3497:3497 -v "$PWD":/w -w /w/plugin oven/bun:1 \
  bun src/cli.mjs serve --db /w/plugin/out/db --host 0.0.0.0 --port 3497
```

`serve` 只读：没有写路由，没有 CORS，Host 头必须是 loopback 名（`127.0.0.1` /
`localhost` / `::1`，防 DNS rebinding，别的名字一律 403），所有响应 `no-store`，
CSP 只允许自己。loopback 访问不需要 key。默认只绑 `127.0.0.1`；在容器里要
发布端口才用 `--host 0.0.0.0`（此时从宿主 `127.0.0.1:3497` 访问正常，用宿主
局域网地址访问会被 Host 检查拒绝，这是设计）。

要让它自己采集（否则只有空库/「不可估」）：

```sh
# 一轮（水位线增量，可反复跑；--dry-run 只打印不发请求）
docker run --rm -v "$PWD":/w -v /root/.pi/agent/magpie.key:/key:ro -w /w/plugin oven/bun:1 \
  bun src/cli.mjs collect --base http://<gateway>/v1 --key-file /key --db /w/plugin/out/db

# 采样器：默认 dry-run（只打印计划）。真实跑要 --no-dry-run，且 burst 默认关闭；
# 打开 burst 必须显式给 --burst-window 和 --max-bursts，真实供应商读用 --live
# （注意：--dry-run 不是 sample 的开关——sample 本来就是 dry run；写上去 exit 3，
#  开关也不接受取值，`--dry-run 5` 会被拒）
docker run --rm -v "$PWD":/w -v /root/.pi/agent/magpie.key:/key:ro -w /w/plugin oven/bun:1 \
  bun src/cli.mjs sample --duration 60
docker run --rm -v "$PWD":/w -v /root/.pi/agent/magpie.key:/key:ro -w /w/plugin oven/bun:1 \
  bun src/cli.mjs sample --no-dry-run --duration 900 \
    --idle 900 --live-interval 600 --max-requests 120
```

## 数据落在哪、权限

- 数据库目录 `--db`（默认 `out/db`）：目录 0700，`quota.db` 文件 0600。
- 里面只有：原始流水字段（不含 key、不含 prompt/回复正文）、额度卡片原始值、
  历史采样、账户别名、以及每轮采集自己的完整性证据（`meta` 表）。
- 提供商/账户在库里是 `provider/acc-N` 别名；地址写成 `http://<gateway>/v1`。
- key 不写库、不写日志、不进报告；`--key-file` 只在进程内读一次。

## 回滚

无需迁移、无系统级改动，删除即回滚：

```sh
magpie plugin rm magpie-quota        # 或 Settings → Plugins → 移除
```

- 插件目录（`/mnt/www/magpie-quota/plugin`）删掉也行；
  magpie 下次启动不会再有这个页面。
- 数据库目录（`out/db`）独立于 magpie，删掉只是丢掉历史采样；
  不删也不会被别的程序读。
- 端口：插件的服务只监听 loopback 的 3497（或用 option 指定的端口），
  不是系统服务，不写 systemd/launchd。

---

## 当前版本 0.9.x 速查（0.9.4 / SPEC 4bbe76b）

这一节取代上文各历史版本章节里已经过时的界面描述；安装/端口/时区/回滚步骤
仍以上文为准。

### 界面：整页「统计明细」，没有技术审计

- 每张卡的第一层只有结论 + 数字 + 「样本少、仅参考」徽章；不出现口径公式、
  来源点数、区间数等机制词。
- 点开卡片是**「统计明细」**：5 列区间表（时间 / 时长 / 额度变化 / 模型 /
  Token 消耗，最多最近 20 段）+ 合计行（段数 / 额度变化合计 / Token 合计 /
  推算总额度）。
- 合计行的推算额度旁带一句**倍数说明**，例如「（= 7 天额度 × 5）」，倍数取自
  报告字段，不是写死的。7 天窗口的账号月额度 = 7 天额度 × 5；自己按
  `Token 合计 ÷ 额度变化合计 × 100 × 倍数` 验算应能对上。
- 没有可估区间的卡**不显示空表格**，只写一句「还没有明细，攒够就能出数」；
  结构性无数字的卡（按量计费 / 没有额度窗口）给一句与状态相符的说明。
- 旧的「技术细节 / 技术审计 / 原因码原文 / 术语表 / 本段折算」折叠**都已删除**。
  排障请直接看 `/report` JSON，那里字段一个不少（A-19）。

### 采样与纪元

- 生产节奏 **65 秒**一次 `?kept=0` 直读（约 1,329 次/天）；60 秒是 magpie 缓存
  下限，65 秒避开 TTL 边界。不是 1800 秒，也不是 10 秒。
- 纪元 `dataSince` 自 0.8.5 上线后固定；0.9.x 升级是 **B 类**：`magpie plugin
  options` 必须把原 `dataSince` 原样带上，**不要重置、不要改成 1800**。
  回滚到 0.8.5 也保持 options 不动；只有回滚到 0.6.x 才需要改回 1800。
- 「积累中 / 没有数字」是新纪元初期的正常状态，绝不显示 0、不拿旧数顶替。

### 安装形态

- 打包产物包内根目录统一为 `package/`（`bun pm pack` 默认）。手工解包用
  `tar xzf ... --strip-components=1`；`magpie plugin add <tgz>` 也按 `package/`
  定位，二者都不受影响。
- 包内只有 `src/`、`page/`、`data/caveats.json`、`docs/`、`README.md`、
  `package.json`；不含 fixture / golden / out / tests，也不含任何 key 或数据库。
