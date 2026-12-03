# docs/archive 总索引

> `docs/archive/` 是**历史证据与已完成过程材料的存放区**，不是现行产品、架构或工程治理依据。
> 现行入口请回到 [`../README.md`](../README.md)；若归档正文与现行文档冲突，以现行文档、生产代码和有效 ADR 为准。

## 2026-12-03 历史过程文档归档

本轮将已完结、且在代码 / 脚本 / 测试 / CI 引用面中无活路径依赖的过程文档统一迁入归档区，共 **259 个归档单元 / 465 个 git 跟踪文件**。移动均通过 `git mv` 完成，保留文件历史。

### 路径映射规则

| 原位置 | 归档位置 | 本轮规模 |
|---|---|---:|
| `docs/implementation-reports/<零引用报告>` | `docs/archive/implementation-reports/<同名>` | 129 个单元 / 268 文件 |
| `docs/research/<已完结研究材料>` | `docs/archive/research/<同名>` | 18 个单元 / 26 文件 |
| `docs/plans/<已完结计划>` | `docs/archive/plans/<同名>` | 21 个单元 / 48 文件 |
| `docs/audit/<零引用历史审计>` | `docs/archive/audit/<同名>` | 87 个单元 / 102 文件 |
| `docs/pipeline-evolution/` | `docs/archive/legacy-dirs/pipeline-evolution/` | 15 文件 |
| `docs/rulecode-audit/` | `docs/archive/legacy-dirs/rulecode-audit/` | 4 文件 |
| `docs/pipeline-health-analysis/` | `docs/archive/legacy-dirs/pipeline-health-analysis/` | 1 文件 |
| `docs/implementation-plans/` | `docs/archive/legacy-dirs/implementation-plans/` | 1 文件 |

### 本轮迁入的主要目录

- `implementation-reports/`：`aa-handoff/`（138 文件）、`adaptive-activation-pri-1182-shared-window/`、`phase0-integration-evidence/`，以及同层已完结单文件实施/验收报告。
- `research/`：`ceb002-execution-archive/`、`ceb003p-execution-archive/`、CEB/Examiner 已完结报告与发布体系审计。
- `plans/`：`2026-05-roadmap/`、`2026-06-console-rebuild/`、`2026-06-intent-engineering/`、`pri-419-l2-agent-loop-migration/`、`quality-dogfood-output/` 及已完结单文件计划。
- `audit/`：`agent-pipeline-audit-2026-09-15/`、`pri-807-phase0/`、`pri768-assets/`、`pri-904-d/` 及同层历史审计。
- `legacy-dirs/`：四个孤立顶层目录 `pipeline-evolution/`、`rulecode-audit/`、`pipeline-health-analysis/`、`implementation-plans/`。

### 明确留在原位的活引用材料

以下材料虽然是历史形态，但仍被代码、脚本、测试、CI、安装/运行说明或冻结研究契约引用，**本轮未移动**：

- `docs/plans/post-mvp-conditional-roadmap.md` — `AGENTS.md`、ADR 与现行架构文档引用。
- `docs/plans/2026-06-diagnostician-split/` — `scripts/eval-diag-quality.ts` 写入报告。
- `docs/plans/acceptance-gate-output/`、`docs/plans/rulehost-mvp-activation.md`、`docs/plans/2026-06-mvp-slimming-candidates-1-2/` 等被生产源码、测试或脚本引用的计划材料。
- `docs/implementation-reports/aa-selector-experiments/`、`examiner-v09/`、`adaptive-activation-*/` 及若干被测试、lab 脚本或变更记录引用的报告。
- `docs/research/pri1038-f2/`、`pri1037-probe-attempts/`、`examiner-productization-20261029/`、`EXAMINER-v4-*` — 被 principle-learning-lab 脚本/测试、`.gitattributes` 或冻结契约引用。
- `docs/audit/cnb-*.md`、`install-mjs-dev-prod-isolation-review-20260920.md`、`pri-815-quality-first/`、`pri-807-safety-net/`、`anonymous-product-telemetry-feasibility.md` 及其他被 `.cnb*`、`.ide/`、脚本、源码注释或测试引用的审计。
- `docs/reports/`、`docs/reviews/`、`docs/specs/`、`docs/process/error-management/` 未纳入本轮搬迁范围。

### 引用处理约定

- 归档前用一次性扫描脚本核查 `scripts/`、`.github/`、`.cnb*`、`.ide/`、`packages/`、`tests/`、`experiment/`、`plugins/`、根级工程文件及现行 docs 引用；扫描脚本保留在会话临时目录 `.tmp/docs-archive-cleanup/`，未入库。
- 对仍留在现行区的文档，指向被归档文件的仓库相对路径和可解析 Markdown 相对链接已同步改写为 `docs/archive/...`。
- 归档正文保留其历史语境，**不作为现行导航或实现依据**；如需引用其中证据，应同时核对其时点、后续 ADR/PR 与当前生产代码。

## 既有归档区

- [`specs/INDEX.md`](specs/INDEX.md) — 已交付或被取代 SPEC 的台账与归档判定。
- [`superpowers/`](superpowers/) — 原 `docs/superpowers/` 历史设计 spec/plan。
- [`fix/`](fix/) — 历史修复报告与迁移材料。
- `reviews/`、`reports/`、`post-commit-bug-analysis/`、`pd-runtime-v2/`、`tests-2026-03/` — 早期评审、报告和运行时材料。
