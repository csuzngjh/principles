# PD-Lab 持续数据集生产 v0.2（`S0`）只读基线矩阵

- **对应规格**：`SPEC-PD-LAB-CONTINUOUS-DATASET-001-v0.2.md`（`S0` 基线与错误路由）
- **生成时间**：2026-12-29
- **代码基线**：`origin/main` `b59859410a`（工作树 `D:\Code\_worktrees\principles\adhoc-20261229-pd-lab-dataset-v02`，分支 `ai/adhoc-20261229-pd-lab-dataset-v02`）
- **本机安装基线**：PD `2.14.8`（`generation=32`，`releaseId=bundled-2.14.8-7682cbf23abb`，`sourceCommit=788c4b5631`）；OpenClaw 插件 `principles-disciple@8.4.1`（`C:\Users\Administrator\.openclaw\extensions\principles-disciple`，已含 `openClawPre` 透传代码）

---

## 1. 三宿主本机工作区只读核对

全程通过 `better-sqlite3` `{ readonly: true, fileMustExist: true }` 只读探查，零写入、零原文输出。

| 宿主 | 工作区路径 | `.state/trajectory.db` | `.pd/state.db` | `.state/principle_training_state.json` |
| --- | --- | --- | --- | --- |
| OpenClaw | `D:\.openclaw\workspace` | 存在（54.68 MB） | 存在（63.06 MB） | **缺失**（`S3` 切片须记录 `ABSENT_AT_SOURCE`） |
| Codex | `C:\Users\Administrator\.codex\pd-workspace` | 存在（2.77 MB） | 存在（0.58 MB） | **缺失** |
| WorkBuddy | `C:\Users\Administrator\.workbuddy\pd-workspace` | 存在（7.37 MB） | 存在（0.58 MB） | **缺失** |

### OpenClaw `.state/trajectory.db` 现状

- `pain_events`：**62 条**（`2026-12-06T11:12:22Z` ~ `2026-12-28T06:22:54Z`，较 12-28 早截面新增 1 条 `mcp_agent_assisted`）。
- `observation_opportunities`：**3,848 条**（`2026-12-14` ~ `2026-12-18T15:51:42Z`），全部为 `behavior_classification='UNEVALUATED'`、`close_state='OPEN'`、`identity_status='incomplete'`、`tool_call_rowid IS NULL`（精确关联仍为 `0`，且 12 月 19 日旧试点到期后未新增前向机会）。
- `environment_snapshots`：**3,848 条**，全部为 `capture_schema_version='pd-environment-snapshot.v2'`。
- `openClawPre` 透传核实：已安装插件 `C:\Users\Administrator\.openclaw\extensions\principles-disciple\dist\bundle.js` 已含 `openClawPre` 构造与 `turnId: openClawPre.runId` 透传；待重签 `purpose='continuous_dataset_v02'` 授权后可收集首批可信原生机会。

---

## 2. OpenClaw `.pd/state.db` `runs` 表字段缺口审计（历史 8 条失败诊断任务）

总计 `tasks = 602`、`runs = 780`（`has_in = 275`、`has_out = 551`、`has_out_ref = 0`）；全库含 `evidence_ref_unbound` 的 `runs` 共 34 条（跨 21 个 `diag_rootcause` 任务）。历史 8 条终态失败任务完全匹配：**4 条 `output_invalid`（`evidence_ref_unbound`）、3 条 `rate_limit`、1 条 `execution_failed`**。

| 审计字段 | 4 条 `evidence_ref_unbound` 实测状态 | `S1` 处理决策 |
| --- | --- | --- |
| `run_id` / `task_id` / `runtime_kind` / `execution_status` / `error_category` / `attempt_number` | 均有值 | 保持不变 |
| `input_payload` | 已有 JSON（12–22 KiB），含 `taskId, contextHash, diagnosisTarget, conversationWindow, sourceRefs, context` | **无需修改 SQLite DDL**：在 `input_payload` JSON 就地补充 `orderedEvidenceIds`、`exclusionReasons`、`modelVersion`、`templateVersion`、`triggerBoundaryAnchor`、`requestDigest`，并执行单次 256 KiB 硬上限与前 3 次 + 末次保留护栏 |
| `output_payload` | **34/34 条 `evidence_ref_unbound` run 全为 `NULL`**（符合 `base-peer-runner.ts` L1085–1088 既有契约） | **保持不写入未校验原始输出**（下游把 `runs.output_payload` 视为已校验 V2 产物）；校验失败原始响应与结构化校验错误继续写入 `tasks.diagnosticJson`（`output_failure_details` + `validator_error_history`） |
| `output_ref` | 全库 `NULL` | 保持可选 |
| 独立校验结果 | 仅存于 `tasks.diagnostic_json`（`lastValidatorErrors`），不在 `runs` 行上 | 沿用现有 `tasks.diagnosticJson` 契约 |

---

## 3. 主线源码基线核实（`b59859410a`）

| 涉及文件 | 现状确认 | 归属切片 |
| --- | --- | --- |
| `packages/principles-core/src/runtime/forward-evidence-public.ts` | 未导出 `linkPainToOpportunity`、`closeObservationOpportunity` | `S1` |
| `packages/principles-core/src/runtime/forward-observation-scope-public.ts` | 未导出 `forwardObservationCloseRuleApproved` | `S1` |
| `packages/principles-core/src/runtime/forward-evidence.ts`（L468、L492） | `linkPainToOpportunity` 仅校验 `/^pain_events:(\d+)$/`，传入 `canonical_pain_id` 跳过查库 | `S1` |
| `packages/host-runtime/src/forward-observation.ts`（L286） | `observeForwardTurnClose` 仅接受 `'codex' \| 'workbuddy'`，缺 `'openclaw'` | `S1` |
| `packages/principles-core/src/runtime/store/context/sqlite-context-assembler.ts`（L953） | 常规会话路径无 `triggerBoundaryAnchor` 截断 | `S1` |
| `packages/principles-core/src/runtime/runner/base-peer-runner.ts` | 无 `input_payload` 256 KiB / 前 3 次 + 末次尝试护栏 | `S1` |
| `packages/principles-core/src/runtime/internalization/diag-rootcause-runner.ts` | `input_payload` 缺有序证据 ID / 排除原因 / 版本 / 锚点 / 摘要 | `S1` |
| `scripts/dev/pd-lab/historical-lineage-audit.mjs`（L22、L431） | `ENVIRONMENT_CAPTURE_SCHEMA` 硬编码 `'pd-environment-snapshot.v1'`，与实库 `v2` 冲突 | `S2` |
| `scripts/dev/pd-lab/admission-probe.mjs`（L3530–3551） | 已有 `d6Grant === null && options.fixture !== true` 入口校验，需强化撤销表联动 | `S3` |
| `scripts/dev/pd-lab/t6-qualification.mjs` & `t6-qualify.mjs` | 固定 `T6_REQUIRED_PATHS` 三路全 `READY`，缺 `requiredPaths[]` 与 `qualificationScope` | `S4` |
| `experiment/prompt-v2/scripts/ab/ab-lib.mjs` | 已有 `requireOfflineTransport` 与摘要工具，缺四类规范化摘要与 `qualificationScope` 强校验 | `S4` |
| `scripts/dev/pd-lab/judge-protocol.mjs` & `judge-protocol-validate.mjs` | 已有纯函数与 bundle 校验器，缺 `judge-protocol-bundle.mjs` 组包 CLI | `S5` |

---

## 4. 第一轮错误经验路由摘要

命令：`npm run error:context -- --paths packages/principles-core/src/runtime,packages/host-runtime/src,scripts/dev/pd-lab`（退出码 `0`，命中 `EP-03` HIGH、`EP-10` MEDIUM）。

关键守卫约束：
1. 失败与拒绝必须携带结构化 `reason` 与 `nextAction`，禁用空 `catch`，禁止将部分成功伪装为 `ok: true`（ERR-236）。
2. 多门控状态须由各自 witness 字段独立推导，测试必须覆盖不一致组合（ERR-182）。
3. 清理/回滚阶段逐项隔离异常为 warning，不覆盖主结果（ERR-197）。
4. 字节预算超限时显式降级并记录原因（ERR-187）；`performance.now()` 计时在 producer 端 clamp（ERR-191）。
5. 分类器必须区分 `UNKNOWN` 与空结果（ERR-224）；严格控制改动在白名单范围内。
