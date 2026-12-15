# 这个目录是「基线」，不是手写的数据

| 文件 | 来源 |
| --- | --- |
| `report-python.json` | 由 `tools/golden.sh --update` 生成：把 Python 参考实现某个**提交**用 `git archive` 导出，在 `python:3.12-slim` 里跑 `python -m mqproto run --snapshot …`，输出原样拷进来 |
| `provenance.json` | 同一次运行写下：提交号、Python 镜像、版本号、snapshot 的 sha256、报告的 sha256 与字节数、四个可估账户的额度值；以及**插件侧**的 `plugin: {version, commit}`（D-39 #2：一个数字答不了"现在跑的是哪个版本"） |

`tests/golden.test.js` 会先校验 `report-python.json` 的 sha256 与 `provenance.json`
一致、snapshot 的 sha256 与记录一致，再拿 JS 的输出和它做深度比较（`rtol 0`），
最后才用 `provenance.headline` 里的四个数字做断言。**数字不写在测试源码里**，
所以「让 JS 通过」不能靠改 JS 或改断言，只能换基线。

当前基线（公开导出版）：

- 提交：`public-export`（mqproto v0.4.3.1）· 镜像：`python:3.12-slim`（Python 3.12.16）
- snapshot：`fixtures/synthetic-20260615/snapshot.json`（**合成**快照，见 `provenance.json`
  的 `synthetic_note`），sha256 `c2df31d3e86d009511f784e0a9cd4327c4b5d76781c74bbf89088693dcc6a0a5`
- 报告 sha256：见 `provenance.json`

## 没有 `../proto` 的机器上跑测试

这份公开导出把**合成** snapshot 放在 `fixture/snapshot.json`
（约 23 MB）。`tools/fixture.sh` 仍按 git 提交取快照，公开导出里没有那个提交，要用就
自己准备快照：

```sh
sh tools/fixture.sh        # -> fixture/snapshot.json（git-ignored，sha256 校验）
```

`tests/helpers.js` 先找 `fixture/snapshot.json`，所以取出一次之后
跑单测不再需要参考实现的 checkout。重新生成基线才需要 `../proto`。

## 换基线（Python 出了修正时）

```sh
cd /mnt/www/magpie-quota

# 1) 让新提交的 Python 和当前 JS 比一次；不相同就到此为止，不改 JS 去凑
PROTO_COMMIT=<new-sha> sh plugin/tools/golden.sh

# 2) 相同则把它记成新基线（重写 report-python.json + provenance.json）
PROTO_COMMIT=<new-sha> sh plugin/tools/golden.sh --update

# 3) 单测跟着跑：golden.test.js 读的是 provenance，不需要改动
docker run --rm -v "$PWD":/w -w /w/plugin oven/bun:1 bun test
```

版本变了要一并改 `EXPECT_VERSION`（`golden.sh` 会拒绝版本不符的导出，不会悄悄换基线）。
**插件自己的版本号变了也要重跑一次 `--update`**：报告与四个数字逐字不变，只有
`provenance.plugin` 那块会动（`tests/version_pair.test.js` 断言它等于 `src/version.js`
的 `VERSION`，免得产物自报一个旧版本）。若修正改变了估算口径（例如 C 系列：5h 窗口代码级禁用、`whole=null` 不再发误差带），
JS 侧要跟着改的是**实现**，不是 golden；改完再回到第 1 步。

## 为什么不用工作区

`../proto` 是活的仓库，别人可能正在改（例如未完成的 `sliding_line(points, cfg)`）。
`golden.sh` 只用 `git archive` 导出的提交，所以「别人改到一半」不会让金标准漂移。
