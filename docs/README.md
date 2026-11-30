# Principles Disciple 文档索引

## PD v2 决策与实施入口（待评审）

[架构决策索引](architecture/README.md) → [证据与投递 ADR-0027](adr/0027-principle-intervention-evidence-and-delivery-contract.md) / [资产与演进 ADR-0028](adr/0028-owner-principle-assets-and-evolution.md) → [Phase 1 SPEC §13](archive/superpowers/specs/2026-08-principle-receipt-design.md#13-pd-v2-phase-1--evidence-foundation-spec)。当前实现、Phase 1 待实施概念和未来目标分层阅读；文档不是运行验收。

> 本文件是 docs/ 目录的导航索引。公开 docs 全部被 git 跟踪;私人 docs 在独立仓库,通过 `$PD_PRIVATE_DOCS_DIR`(环境变量,默认 `~/principles-private/docs`)直接访问。

## 公开文档(本仓库)

### architecture/
系统设计文档:PD_ARCHITECTURE_OVERVIEW、DOMAIN_MODEL、COMPONENTS、DATA_ARCHITECTURE、OBSERVABILITY_ARCHITECTURE、SECURITY_ARCHITECTURE、AGENT_SOFTWARE_CONTRACT、ACTIVATION_CHANNELS、INTERNALIZATION_PIPELINE、PRUNING_PIPELINE、ERROR_ARCHITECTURE、CODEX_CLI_ADAPTER_DESIGN、CONFIGURATION_ARCHITECTURE、GLOSSARY、PERFORMANCE_BUDGETS、VERSIONING_AND_COMPATIBILITY、pd-task-manager、PD_Owner_Reader_Companion、PD_Pain_Signal_Audit、PD_SYSTEM_ARCHITECTURE、PD_System_Dynamics_Model、README、unified-friction-observer、AGENT_VALUE_PROP、ARCHITECTURE、WEBSITE_SPEC、runtime-v2-principle-lifecycle-review

### adr/
架构决策记录(ADR-0001 起,持续累积)

### brand/
品牌设计:PD_BRAND_CONSTITUTION、PD_UX_PRINCIPLES

### product/
产品定义:PRODUCT_IDENTITY

### plans/
历史 plan 归档(原位保留)

### process/
- `error-management/` — ERR 权威=structured records 树(`records/patterns|occurrences`,经 `npm run error:record` 写入);ERROR_PATTERN_INDEX=路由 SSoT;ERROR_EXPERIENCE_HANDBOOK、ERROR_ARCHIVE=冻结历史快照(PRI-799 Phase C)
- `release/` — 发布流程:release-go-no-go-checklist、RELEASE_PROCESS(中英)
- `contributing/` — 贡献规范:CONTRIBUTING(中英)
- `DEVELOPMENT.md`、`TESTING.md`

### runbooks/
用户操作手册:USER_GUIDE(中英)、VALUE_PROPOSITION(中英,已归档,见文件顶部 ARCHIVED 标注)

### specs/
在办 SPEC 与可执行行为规约:
- [SPEC-PD-SERVICE-HOST-001](specs/SPEC-PD-SERVICE-HOST-001.md) — PD-owned 后台服务生命周期架构（Architecture Approved：ADR-0020 §11.6 dated amendment；Implementation Not Started）
- [Service Host 技术设计](specs/SPEC-PD-SERVICE-HOST-001-TECHNICAL-DESIGN.md) — 包边界、平台触发、Worker 复用与迁移方案（Architecture Approved；Implementation Not Started）
- 顶层 `.md` — 仍未实现、部分实现或仍是现行权威的 SPEC
- `features/` — 26 个可执行 `.feature` BDD 规约(被各包 `tests/bdd/*.steps.ts` 消费,勿当文档搬走)
- `PD_Release_Delivery_SPEC_v1.2/` — 发布交付 SPEC 族

### archive/
历史归档:
- `specs/` — 已交付完成或已被同族新版取代的 SPEC(69 篇),台账见 [`archive/specs/INDEX.md`](archive/specs/INDEX.md)
- `superpowers/` — 原 `docs/superpowers/` 的设计 spec 与 plan，归档说明见 [`archive/superpowers/README.md`](archive/superpowers/README.md)
- `fix/` — 历史修复报告与迁移计划
- `LEGACY_ENTRYPOINT_CENSUS.md`
- `architecture-audit-2026-06.md`
- `post-commit-bug-analysis/2026-06-28-report.md`
- `reviews/`(3 个 2026-05 评审:plugin-core-inventory、phase-1a-rulehost-activation-retrospective、document-vs-code-drift)
- `reports/production-e2e-low-risk-activation-2026-05-17.md`
- `pd-runtime-v2/NOCTURNAL_MIGRATION_MAP.md`

## 私人文档(独立仓库)

私人 docs 在独立 git 仓库 `D:/Code/principles-private/`(路径由 `$PD_PRIVATE_DOCS_DIR` 覆盖),**直接读取私有仓库路径**,不再使用 `docs/.private/` junction。

子目录:agents/、articles/、configuration/、design/、exemplars/、memory/、okr/、operator/、pd-runtime-v2/、product/、prototypes/、quality-reports/、reports/、reviews/、runbooks/、troubleshooting/、user/

常用私人 docs:
- `$PD_PRIVATE_DOCS_DIR/agents/issue-tracker.md` — Linear 工作流
- `$PD_PRIVATE_DOCS_DIR/agents/triage-labels.md` — 分诊标签
- `$PD_PRIVATE_DOCS_DIR/agents/domain.md` — 领域文档工作流
- `$PD_PRIVATE_DOCS_DIR/product/emotional-value.md` — 情绪价值设计准则
- `$PD_PRIVATE_DOCS_DIR/exemplars/` — PR review exemplars

## AI 助手访问规则

- 公开 docs:直接通过 `docs/<path>` 访问
- 私人 docs:直接读 `$PD_PRIVATE_DOCS_DIR/<path>`(环境变量,默认 `~/principles-private/docs`);**主仓库内不存在 `docs/.private/`**
- **搜索**:私有 docs 在主仓库目录树外,`rg`/grep 搜不到——需要搜索时到私有仓库目录内执行
- **修改**:只改私有仓库内的文件,并在私有仓库 commit + push;不得在主仓库创建私有内容副本
- **隐私**:公开 PR/issue/commit message 不得粘贴私有 docs 正文,只能引用路径
- **验证**:运行 `node scripts/setup-private-docs-symlink.mjs --check` 确认私有 docs 路径可解析(只打印,不创建)

## 自动化校验

`npm run check:docs-structure` 校验以下不变量(已集成到 `verify:merge`):

1. `docs/.private/` 下无 git 跟踪文件(主仓库不跟踪任何私有内容,应为 0)
2. 9 个关键 docs 文件存在(导航索引引用的路径,防止路径被意外改动)
3. `docs/` 根目录无散落 `.md` 文件(除 README.md,所有文档应归入 4 层子目录)

违反任何一项都会阻塞 PR 合并。
