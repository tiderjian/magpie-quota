# 文档索引

本仓库根目录就是 magpie-quota 插件包（`magpie plugin add github:tiderjian/magpie-quota`）。

| 文件 | 内容 |
| --- | --- |
| [`SPEC.md`](SPEC.md) | 功能规格与验收清单（唯一判据） |
| [`ADR-0001-quota-estimation-v0.md`](ADR-0001-quota-estimation-v0.md) | 口径起点：用已用 token ÷ 已用百分比反推额度 |
| [`ADR-0002-interval-estimator.md`](ADR-0002-interval-estimator.md) | 区间法估计器与各项裁决（D-1…） |
| [`CONTRACT.md`](CONTRACT.md) | `/report` 等接口与 JSON 契约 |
| [`INSTALL.md`](INSTALL.md) | 安装、端口、配置、回滚 |
| [`RISKS.md`](RISKS.md) | 已知风险与边界 |
| [`BACKLOG.md`](BACKLOG.md) | 未做与待议 |
| `templates/` | 任务包 / 评审 / 验收模板 |

数据说明：`fixture/snapshot.json` 与 `golden/report-python.json` 都是**合成**数据，
不含任何真实账号、额度或用量；`tools/golden.sh` 需要自备 Python 参考实现。
