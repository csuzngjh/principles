# Documentation Index

本文件只做导航，不复制制度正文。若文档与生产代码冲突，以生产代码、schema/migration、production wiring 与有效 ADR 为准。

## 1. 现行权威入口（先读这里）

| 要回答的问题 | 权威入口 |
|---|---|
| PD 是什么、边界在哪里 | [product/PRODUCT_IDENTITY.md](product/PRODUCT_IDENTITY.md) |
| 当前架构总览与责任边界 | [architecture/PD_ARCHITECTURE_OVERVIEW.md](architecture/PD_ARCHITECTURE_OVERVIEW.md) |
| 架构文档怎么检索 | [architecture/README.md](architecture/README.md) |
| 为什么做过某个架构取舍 | [adr/](adr/) |
| MVP 之后的条件化方向 | [plans/post-mvp-conditional-roadmap.md](plans/post-mvp-conditional-roadmap.md) |
| 现行功能级验收行为 | [specs/features/](specs/features/) |
| 错误经验路由与复盘制度 | [process/error-management/](process/error-management/) |

仓库级工程宪章在根目录 [`../AGENTS.md`](../AGENTS.md)；它不是本目录下的普通文档。

## 2. 现行工作区（按用途进入）

这些目录仍可能包含计划、实施证据、评审或运行材料。除上方“现行权威入口”外，它们通常是**时点性工作证据**，不要单独当作现行设计依据。

| 目录 | 用途 |
|---|---|
| [architecture/](architecture/) | 现行架构说明、边界分析与技术设计入口 |
| [adr/](adr/) | 架构决策记录；先核对 status / superseded-by |
| [product/](product/) | 产品身份、叙事与价值定义 |
| [concepts/](concepts/) | 行为偏差事件、评价语义等概念契约 |
| [specs/](specs/) | 现行或待实施 SPEC；`specs/features/` 是 BDD 验收源 |
| [plans/](plans/) | 仍在执行或仍有活引用的实施计划/路线材料 |
| [process/](process/) | 工程过程、发布流程、PD-Lab 与错误管理 |
| [runbooks/](runbooks/) | 运维与人工操作手册 |
| [implementation-reports/](implementation-reports/) | 仍有脚本、测试或冻结证据引用的实施报告 |
| [research/](research/) | 仍被实验脚本、授权链或冻结契约引用的研究材料 |
| [audit/](audit/) | 仍被 CI、安装器、源码或测试引用的审计材料 |
| [reports/](reports/) | 时点性验证/验收/盘点报告；不作为 SSoT |
| [reviews/](reviews/) | 评审记录、golden trajectory 相关证据 |
| [technical-design/](technical-design/) | 详细技术设计材料 |
| [testing/](testing/) | 测试策略与测试说明 |
| [case-studies/](case-studies/)、[experiments/](experiments/)、[proposals/](proposals/) | 专题案例、实验与提案材料 |
| [release/](release/) | 发布相关材料 |
| [brand/](brand/) | 品牌与表达资产 |

## 3. 历史归档（非现行依据）

[`archive/`](archive/) 存放已完结、被取代或仅具历史证据价值的材料。总索引与本轮迁移映射见 [`archive/INDEX.md`](archive/INDEX.md)。

- [`archive/specs/INDEX.md`](archive/specs/INDEX.md) — 已交付或被取代 SPEC 的台账；
- [`archive/implementation-reports/`](archive/implementation-reports/) — 已完结实施/验收报告；
- [`archive/research/`](archive/research/) — 已完结研究过程与实验归档；
- [`archive/plans/`](archive/plans/) — 已完结计划、路线图和历史 handoff；
- [`archive/audit/`](archive/audit/) — 历史过程审计；
- [`archive/legacy-dirs/`](archive/legacy-dirs/) — 已退役的孤立顶层语料/分析目录；
- [`archive/superpowers/`](archive/superpowers/)、[`archive/fix/`](archive/fix/) — 更早期的专项历史材料。

判断 current vs archive 的规则：

1. 先查本 README 的“现行权威入口”与有效 ADR；
2. 再查生产代码、schema、测试和脚本的真实引用；
3. `archive/` 只用于理解历史因果，不用于推导当前应当怎么实现；
4. 如果需要复活归档设计，必须先创建新的现行 SPEC/ADR 或明确 Owner 决策。

## 4. 私密文档

私密文档属于独立的 **principles-private** 仓库，不属于本公开仓库，也不会复制进来。公开仓库中没有 `docs/.private` junction；需要私密治理、产品情绪价值或 Owner 敏感材料时，直接读取独立私有仓库中的对应文件。工程宪章 §26 是唯一权威说明。

## 5. 结构校验

`node scripts/check-docs-structure.cjs` 校验 docs 的最低结构约束：私有文档不得入库、关键入口必须存在、docs 根目录不得散落额外 Markdown。该脚本不判断语义真伪；语义权威仍按上方规则判断。
