# magpie-quota

给 [magpie](https://github.com/yetone/magpie) 用的一个插件：看看你的几个 AI 订阅（Kimi、MiniMax、DeepSeek、WorkBuddy 这类）
**一个月大概能用多少 token**。

装完以后，magpie 侧栏的 Plugins 里会多一个「订阅额度」页面：每个账号一块，写着推算的月额度、一个区间，
以及这个数有多可信。

## 它解决什么问题

订阅的配额通常只告诉你「已经用了百分之几」，不告诉你「总共能用多少 token」。
这个插件把百分比和用量记录对起来，估出那个「总共能用多少」——这样才比得出哪个订阅更划算、还剩多少。

## 它是怎么算的

只用一个事实：**额度百分比每掉一档，这段时间里用掉的 token 是查得到的**。

    这段时间用了 12M token，额度从 37% 掉到 36%
    → 1% ≈ 12M
    → 100% ≈ 1.2B / 月

这样的「已知小段」攒得越多，估得越稳。页面上的**区间**表示：按目前攒到的段，真实值大致落在这两头之间；
段太少时只会显示「积累中」，或者只给区间、不给单个数。

## 安装

    magpie plugin add github:tiderjian/magpie-quota
    magpie plugin on magpie-quota        # 多数情况 add 完已经是开着的

刷新 magpie：侧栏 Plugins → 订阅额度。

- 默认端口 **3497**
- 网关 key 默认读 `~/.pi/agent/magpie.key`；也可以用环境变量 `MAGPIE_GATEWAY_KEY`（本机访问不需要 key）
- 数据存在 `~/.magpie-quota`（一个 SQLite 文件）；只留最近 30 天的采集数据，更早的自动删掉

## 第一次打开

刚开始多半是「积累中」——它要等额度百分比动几格，才攒得出第一条「已知小段」，一般要过一阵才有数。
有数之后每个账号你会看到：

| 看到的东西 | 意思 |
| --- | --- |
| 推算月额度 | 按现在的数据，这个订阅一个月大约能用多少 token |
| 区间 [低..高] | 真实值大概率落在的范围；是估算，不是精确额度 |
| 可信度 | 高 / 中 / 低 / 仅参考；样本少或数据不稳会降级，并写明原因 |
| 窗口 × 模型 | 展开能看 5 小时 / 7 天 / 月各窗口，以及各模型占的份额 |
| 积分 | 有些供应商直接写明了额度（Credits），这种直接显示，不用估 |

## 它做什么、不做什么

- 只发**只读**请求（GET），不消耗 token，不改 magpie 的设置，也不碰你的对话
- 不猜供应商的计费规则，只用「掉了多少百分点 + 这段时间用了多少 token」
- 不需要 Python，也不需要额外装数据库服务

## 常见问题

**端口被占 / 页面打不开** — 日志里会有 `port 3497 busy`，换个端口再刷新：

    magpie plugin options magpie-quota '{"port": 3500}'

**想读得更勤** — 默认每 10 分钟读一次额度；想每 65 秒读一次（直接向供应商要）：

    magpie plugin options magpie-quota '{"sustainedLive": true}'

**换机器 / 重装** — 把 `~/.magpie-quota` 一起带走（或用选项 `dbDir` 指到旧目录），统计能接着用。
也可以设 `dataSince` 只统计某个时间点之后的数据。

## 更多文档

- [`docs/SPEC.md`](docs/SPEC.md) — 完整需求与验收条款
- [`docs/ADR-0002-interval-estimator.md`](docs/ADR-0002-interval-estimator.md) — 区间法的推导与取舍
- [`docs/CONTRACT.md`](docs/CONTRACT.md) — 本机接口与 JSON 结构
- [`docs/INSTALL.md`](docs/INSTALL.md) — 安装 / 升级 / 回滚详细版
- [`docs/RISKS.md`](docs/RISKS.md) — 已知风险和边界

## 开发

    bun test        # 720 个测试
    bun pm pack     # 打包

`fixture/` 和 `golden/` 是合成数据，不含真实账号。

MIT
