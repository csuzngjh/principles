# PD 架构文档（Architecture Documentation）

> 2026-12-05 校准。**唯一现役全局视图**：[PD Architecture Overview](PD_ARCHITECTURE_OVERVIEW.md)。下列活文档分别解释该视图的一部分，不是并列的拓扑真值。冲突先核对当前源码、manifest、schema/migration、守卫和有效 ADR；不要用旧审计绕过 [AGENTS.md §8.3](../../AGENTS.md#83-legacy-architecture)。

## Active Architecture

| 查什么 | 现役入口 |
| --- | --- |
| 系统总览 | [PD Architecture Overview](PD_ARCHITECTURE_OVERVIEW.md)；[Architecture](ARCHITECTURE.md) 是旧入口的导航页。 |
| 包、目录、进程、职责 | [System Architecture](PD_SYSTEM_ARCHITECTURE.md) · [Components](COMPONENTS.md) |
| 领域与命名 | [Domain Model](DOMAIN_MODEL.md) · [Glossary](GLOSSARY.md) |
| Pain、诊断、内化、激活 | [Internalization Pipeline](INTERNALIZATION_PIPELINE.md) · [Activation Channels](ACTIVATION_CHANNELS.md) · [MVP Core Loop Contract](MVP_CORE_LOOP_CONTRACT.md) |
| 存储、配置、版本 | [Data Architecture](DATA_ARCHITECTURE.md) · [Configuration Architecture](CONFIGURATION_ARCHITECTURE.md) · [Versioning and Compatibility](VERSIONING_AND_COMPATIBILITY.md) |
| 安全、可观测性、性能 | [Security Architecture](SECURITY_ARCHITECTURE.md) · [Security Baseline](SECURITY_BASELINE.md) · [Error Architecture](ERROR_ARCHITECTURE.md) · [Observability](OBSERVABILITY_ARCHITECTURE.md) · [Performance Budgets](PERFORMANCE_BUDGETS.md) |
| 后台 Worker / 无 UI | [Service Host SPEC](../specs/SPEC-PD-SERVICE-HOST-001.md) · [Service Host 源码](../../packages/pd-cli/src/services/service-host/)；实际安装状态需另验。 |
| Hooks / 拆包边界 | [Signal Detection Sync Path](SIGNAL_DETECTION_SYNC_PATH_BOUNDARIES.md) · [Satellite Bundle Boundary](SATELLITE_BUNDLE_DEPENDENCY_BOUNDARY.md) · [Worktree Governance](WORKTREE_GOVERNANCE.md) |
| 规则、使用与决策 | [根 AGENTS.md](../../AGENTS.md) · [架构决策记录](../adr/)（以原文的 Status / Amendment 为准） · [文档总入口](../README.md) |

[Agent-Software Contract](AGENT_SOFTWARE_CONTRACT.md) 只作为现役写入边界参考；三层方案、候选 CLI 与 Phase 路线未因收录而生效。[Pruning Pipeline](PRUNING_PIPELINE.md) 仅保留现役只读部分，不能据历史写链增代码。

## Historical Audits & Superseded Designs

**仅供参考，切勿作为现行实现依据。** 点时审计不改正文；当时的 Implemented 或 Accepted 不会使已经删除的模块重新生效。未获接受的提案也不是实施授权。

| 类别 | 文档 |
| --- | --- |
| 已完全取代的旧设计 | [PD Task Manager](pd-task-manager.md) · [Unified Friction Observer](unified-friction-observer.md) · [旧原则生命周期审阅](runtime-v2-principle-lifecycle-review.md) |
| 决策与阶段回顾 | [ADR-0023 评审摘要](ADR-0023-review-summary.md) · [ADR-0024 评审摘要](ADR-0024-review-summary.md) · [安装日志分析](installer-journal-integration-analysis.md) · [生命周期防线分析](workspace-lifecycle-guard-analysis.md) |
| Codex 历史方案 | [早期设计](CODEX_CLI_ADAPTER_DESIGN.md) · [阶段 SPEC](CODEX_CLI_ADAPTER_SPEC.md) · [SPEC 评审](CODEX_CLI_ADAPTER_SPEC.review.md) · [G1 探针报告](CODEX_G1_CONTRACT_PROBE_REPORT.md)；当前接线见系统架构。 |
| 架构点时审计 | [架构复杂度审计](PD-complexity-reduction-audit.md) · [Pain Signal 审计](PD_Pain_Signal_Audit.md) · [原则身份设计审计](principle-identity-reconciliation.md) · [Modern MCP 评估](PD_MODERN_MCP_ARCHITECTURE_ASSESSMENT_v1.0.md) · [PoC 材料](poc/) |
| 战略与历史阅读材料（非代码清单） | [系统动力学视角](PD_System_Dynamics_Model.md) · [PD v2 Owner 阅读伴侣](PD_Owner_Reader_Companion.md) |

### 专项文档和提案（不作为全局架构依据）

- 仍需按各自 Status / 现行实现查证：[Feature flag governance](feature-flag-governance.md)、[版本模型](version-model.md)、[发布依赖图](release-dependency-map.md)、[遥测](product-telemetry.md)、[网站 SPEC](WEBSITE_SPEC.md)、[Agent 价值定位](AGENT_VALUE_PROP.md)。
- 部分批准或仍为提案：[Marketplace SPEC](CHATGPT_PLUGIN_MARKETPLACE_SPEC.draft.md)、[Agent 交付模型](AGENT_DELIVERY_OPERATING_MODEL.md)、[Credential 决策](CREDENTIAL_GOVERNANCE_DECISION.md)及[实现提案](CREDENTIAL_GOVERNANCE_IMPLEMENTATION_PROPOSAL.md)、[安装完整性 SPEC](INSTALL_INTEGRITY_SPEC.md)、[安装架构提案](PD_Installation_Architecture_v2.md)、[STDIO PoC SPEC](POC_A_DUAL_ERA_STDIO_READINESS_SPEC_v1.1.md)。

### 点时工单审计

- [PRI-1326_R2_REMEDIATION_REPORT](PRI-1326_R2_REMEDIATION_REPORT.md)
- [PRI-659-update-surface-contract-map](PRI-659-update-surface-contract-map.md)
- [PRI-661-release-manager-adoption-analysis](PRI-661-release-manager-adoption-analysis.md)
- [PRI-698-phase4-preflight-analysis](PRI-698-phase4-preflight-analysis.md)
- [PRI-698-release-manager-authority-convergence-audit](PRI-698-release-manager-authority-convergence-audit.md)
- [PRI-701-legacy-updater-usage-drain](PRI-701-legacy-updater-usage-drain.md)
- [PRI-709-migration-readiness-report](PRI-709-migration-readiness-report.md)
- [PRI-709-release-metadata-source-contract](PRI-709-release-metadata-source-contract.md)
- [PRI-727-release-metadata-publishing](PRI-727-release-metadata-publishing.md)
- [PRI-729-convergence-result](PRI-729-convergence-result.md)
- [PRI-729-release-manager-adoption-audit](PRI-729-release-manager-adoption-audit.md)
- [PRI-730-runtime-v2-surface-convergence-audit](PRI-730-runtime-v2-surface-convergence-audit.md)
- [PRI-731-evolution-worker-reality-audit](PRI-731-evolution-worker-reality-audit.md)
- [PRI-732-install-trust-root-provisioning](PRI-732-install-trust-root-provisioning.md)
- [PRI-736-evolution-status-reality-audit](PRI-736-evolution-status-reality-audit.md)
- [PRI-737-evolution-worker-reality-audit](PRI-737-evolution-worker-reality-audit.md)
- [PRI-737-post-merge-reality-check](PRI-737-post-merge-reality-check.md)
- [PRI-737-user-upgrade-validation-report](PRI-737-user-upgrade-validation-report.md)
- [PRI-743-reality-audit](PRI-743-reality-audit.md)
- [PRI-747-connectivity-audit-phase1](PRI-747-connectivity-audit-phase1.md)
- [PRI-749-runtime-readiness-audit](PRI-749-runtime-readiness-audit.md)
- [PRI-750-trajectory-data-reality-audit](PRI-750-trajectory-data-reality-audit.md)
- [PRI-751-ai-developer-complexity-audit](PRI-751-ai-developer-complexity-audit.md)
- [PRI-751-feature-flag-reality-matrix](PRI-751-feature-flag-reality-matrix.md)
- [PRI-755-principle-activation-experience-reality-audit](PRI-755-principle-activation-experience-reality-audit.md)
- [PRI-760-flag-reality-matrix](PRI-760-flag-reality-matrix.md)
- [PRI-762-pain-admission-flag-reality-review](PRI-762-pain-admission-flag-reality-review.md)

### 维护约定

- 改架构前先核实生产入口；维护活文档与相对链接，避免复制另一份拓扑表。
- 修改锁定术语要同时核对 Domain Model 和 Glossary，走既有 ontology 评审；改技术决策先确认对应 ADR。
- 取代旧设计时保留正文和链接，在顶部标注 Historical / Superseded 并指向现役替代；审计报告只在索引分类，不改原证据。
