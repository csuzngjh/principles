# PD v2.8.14 — Installation UX & Governance Observability Final Report

日期：2026-11-30  
分支：`ai/adhoc-20261130-installation-ux-observability-c1f2dc`  
基线：`655a074ce chore: version packages [version-packages] (#2836)`

## 1. 原始问题及源码证据

### P1 — Full Chain 语义不一致

调查确认当前实现中，`internalization_full_chain` 控制的是自动 consumer 的 runner-kind 扫描范围，而不是链拓扑本身：

- 默认 Full Chain 扫描范围：`dreamer → philosopher → scribe → artificer → evaluator → rollout_reviewer`。
- 显式关闭后降级为 `dreamer` only。
- `rollout_reviewer` 是 AI 审查阶段，不是 Owner 人工门禁；真正最终人工门禁是 Owner approval queue。
- `pd runtime internalization run-once` 是显式操作员执行路径，不由 `internalization_full_chain` 自身门禁。

但部分注释、Console 文案和 README/架构文档仍沿用旧的“rollout_reviewer 被排除、需人工触发”或“低风险可自动激活”表述，形成明确矛盾。

### P2 — 首次安装状态与 Pain 授权不可理解

调查确认：

- 不指定 `--host` 时合法结果是 `host=none` / Service-Host-only，不是安装失败。
- `--yes` 不代表选择 OpenClaw；`--json` / `--non-interactive` 本身也不是宿主或调度授权。
- `host=none` 可以形成 `service_host_owned`，同时 readiness  truthful 保持 `waiting_for_host_binding`。
- OpenClaw readiness 需要 workspace、ownership、host-tool declaration、evidence port、credentials 等事实；declaration/evidence 可能要求 OpenClaw Gateway 至少启动一次。
- `automatic_pain_submission` 默认 OFF、workspace-scoped，且与 signal collection、internalization auto consumer 是三个独立能力。

原安装输出没有一个统一的、机器可读的宿主接入证据投影和 Pain 授权投影，OpenClaw readiness 失败细节也丢弃了具体失败检查项。

### P3 — 后台推进状态不可观测

已有资产包括 `SqliteTaskStore.aggregatePipelineHealth`、`SqliteRunStore.listStageRunSamples`、`InternalizationQueueReadModel` 和 `pd service status` 组合契约；但 Owner 无法在每个 workspace 维度直接看到 runner 任务积压、精确 readiness、retry/backoff、leased、失败、人工待处理、24h 执行结果和 runner 耗时。

## 2. 修改文件清单

### P1 — 文档/注释一致性（无生产执行逻辑变更）

- `packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts`
- `packages/principles-core/src/runtime/internalization/__tests__/queue-actionability.test.ts`
- `packages/pd-cli/src/commands/runtime-internalization-run-once.ts`
- `packages/pd-console/src/ui/utils/agent-metadata.ts`
- `docs/architecture/ACTIVATION_CHANNELS.md`
- `docs/architecture/INTERNALIZATION_PIPELINE.md`
- `README_AGENT.md`
- `README_AGENT_EN.md`
- `docs/runbooks/ops/rulehost-owner-runbook.md`
- `docs/plans/2026-06-mvp-slimming-candidates-1-2/c2-live-runner-chain.md`
- `packages/host-runtime/tests/internalization-consumer-cycle-full-chain-scope.test.ts`（新增回归）

### P2 — 安装 UX / 授权清晰度

- `packages/create-principles-disciple/src/index.ts`
- `packages/create-principles-disciple/src/mvp-config.ts`
- `packages/create-principles-disciple/src/service-host-provisioning.ts`
- `packages/create-principles-disciple/src/install-summary.ts`
- `packages/create-principles-disciple/src/installer.ts`（仅把 sibling-host refresh 结果作为结构化证据带上，不改变刷新策略）
- `packages/create-principles-disciple/src/i18n.ts`
- `packages/create-principles-disciple/tests/install-output-ux.test.ts`（新增）
- `packages/create-principles-disciple/tests/install-summary.test.ts`
- `packages/create-principles-disciple/tests/service-host-provisioning.test.ts`

### P3 — 后台执行观测

- `packages/principles-core/src/runtime/internalization-queue-read-model.ts`（仅新增可选 `bootstrapIfMissing` 透传，默认行为不变）
- `packages/pd-cli/src/services/service-host/status/execution-observability.ts`（新增）
- `packages/pd-cli/src/services/service-host/scheduler/service-status.ts`
- `packages/pd-cli/src/services/service-host/index.ts`
- `packages/pd-cli/src/services/service-host/managed-run.ts`（admission 语义修正，不改变调度/执行策略）
- `packages/pd-cli/src/commands/service-lifecycle.ts`
- `packages/pd-cli/tests/services/service-host/execution-observability.test.ts`（新增）
- `packages/pd-cli/tests/services/service-host/service-status-observability.test.ts`（新增）
- `packages/pd-cli/tests/services/service-host/service-status-compose.test.ts`
- `packages/pd-cli/tests/services/service-host/managed-run.test.ts`
- `docs/runbooks/PD_SERVICE_HOST_SCHEDULER.md`

## 3. 每项改进的实际效果

### P1

只修复已确认的语义矛盾：

- 明确 `rollout_reviewer` 属于 full-chain 自动扫描范围。
- 明确 rollout reviewer 是 AI 审查，不是 Owner 最终审批。
- 明确所有 activation 通道最终仍需 Owner approval；不存在绕过 Owner 的自动激活通道。
- 明确 `run-once` 是操作员显式执行路径。
- 对历史/已被取代的设计文字做历史定位，而不是重写无关文档。

未改变：

- runner 扫描范围；
- consumer 状态机；
- lease/retry/backoff；
- Owner approval queue；
- activation gate。

### P2

安装成功且结果 runtime-usable 时，JSON 新增向后兼容字段：

- `hostInstalls`：按宿主投射已有安装/手动动作证据；`host=none` 为 `[]`，不伪造宿主接入。
- `hostBinding`：仅 `host=none` 时出现的显式非绑定证据（`state=no_host_selected`、`bound=false`、workspace、真实 installer 下一步），让机器消费者不必把空数组解释为“证据缺失”。
- `hostRefreshInstalls`：升级导致 sibling host binding 需要刷新时，逐 host 投射 refresh 成功/失败证据；不再要求机器消费者解析人类 `hostSummary` 文案。该字段是证据补全，不改变既有 refresh best-effort 策略。
- `painAutomation`：workspace-scoped 三开关投影：
  - Signal Collection（registry default ON）
  - Automatic Pain Submission（registry default OFF）
  - Internalization Auto Consumer（registry default ON）

失败、未提交或不可 runtime-use 的安装不输出这些“可用安装”投影，避免把失败伪装为成功。

人类可读输出现在明确说明：

- hostless 安装已安装 PD core，但未接入宿主；
- workspace 等待 host binding；
- 下一步只能通过真实支持的 installer `--host openclaw|codex|workbuddy` 路径绑定；
- 三个 Pain/内部化能力互相独立；
- Automatic Pain Submission 默认 OFF 时，观察不等于 Pain 提交，也不会创建 Diagnostician task；
- 开启方式只指向现有 workspace config / Console feature settings。

OpenClaw readiness failure 现在保留具体失败检查项，例如 `declaration` / `evidencePort`，并在适当时提示先启动一次 OpenClaw Gateway 以持久化 host declaration/evidence。Ownership handover 仍被拒绝；没有跳过 readiness。评审后另修复了 post-install checklist：`openclaw.json` 尚不存在导致 `configAction=skipped` 时，状态是 `pending_first_start` / “first host start required”，不再显示为 already in effect。

### P3

`pd service status` 每个 workspace 新增 `executionObservability` 子句，范围明确标注为 `internalization_runner_tasks`，只覆盖六个 internalization peer runner kinds。

队列事实包括：

- `statusPendingCount`：原始状态见证，不等价于 ready；
- `retryWaitCount`、due/backoff 拆分；
- `leasedCount`、expired active lease witness；
- `failedCount`；
- `needsHumanReviewCount`；
- oldest waiting witness；
- scan-limit 下界标记。

精确 readiness 通过既有 `InternalizationQueueReadModel` 派生：

- ready count；
- blocked count；
- dependency-failed count；
- retry-not-due count；
- lease conflict / unresolvable / invalid metadata / suppressed count；
- no-ready reason；
- oldest ready age。

运行事实包括：

- 24h window；
- attempted / succeeded / failed / active counts；
- execution-status counts；
- per-runner duration stats；
- slowest runner witness。

缺失、损坏或不可读的 `state.db` 会 truthful degraded/unavailable；不会伪造为健康零值。缺失 DB 不创建文件，也不算 witness failure；损坏/不可读只 degrade 对应 workspace 子句，不让整个 status 读取失败。评审后另补充：`pd service status` 的 `lastRun.managed` 现在投射最近一次 service cycle 的 per-workspace admission/skipReason/skipNextAction（不复制 execution payload）；managed-run 中 budget exhausted、adapter throw before structured result、no supporting adapter 三类未真正执行 Worker 的记录从 `executed` 修正为 `skipped`。exact readiness 也改为读取该 workspace 的实际 enabledChannels，而不是硬编码默认通道集合；六个 runner 范围外的 suppressed 诊断不再混入 in-scope `suppressedCount`；latest run failed/refused 时 status `nextAction` 指向该 run 的恢复动作，而不是泛化“状态一致”；所有 observability 异常原因使用封闭分类，不透传 SQLite/read-model 原始错误文本（避免 task/run/pain id 泄漏）。

## 4. 修改前后的安装体验对比

### 修改前

- `host=none` 虽合法，但用户不易分辨“核心已安装”和“宿主未接入”。
- JSON 中没有统一的 per-host 证据投影；manual action 与 host result 分散。
- Pain 三个能力没有统一可读投影，用户容易把 signal collection 或 internalization consumption 误解为 Pain 自动提交授权。
- OpenClaw readiness 失败细节不足，用户不知道 declaration/evidence 可能需要首次 Gateway start。

### 修改后

hostless 成功安装会明确表达：

- PD core installed；
- no host adapter selected/installed；
- workspace waiting for host binding；
- 下一步运行 installer 并显式选择真实宿主。

JSON 示例语义：

```json
{
  "hostInstalls": [],
  "hostBinding": {
    "hostAdapter": "none",
    "state": "no_host_selected",
    "bound": false
  },
  "painAutomation": {
    "scope": "workspace",
    "signalCollection": { "enabled": true, "source": "registry_default" },
    "automaticPainSubmission": { "enabled": false, "source": "registry_default" },
    "internalizationAutoConsumer": { "enabled": true, "source": "registry_default" }
  }
}
```

该示例是语义摘录，不代表完整输出字段集合。

## 5. 授权安全验证结果

已验证/保持：

- `automatic_pain_submission` 默认 OFF。
- 未授权时输出明确说明观察数据不会自动提交 Pain，也不会创建 Diagnostician task。
- 授权作用范围是 workspace。
- 缺失、畸形、过大或不可读 config 不猜测 OFF，而是 `enabled:null` / unavailable。
- workspace override 即使是显式 `false` 也与 registry default 区分。
- 没有自动修改生产用户授权状态。
- 没有新增授权管理系统或重复入口；只指向既有 config / Console feature settings。
- 多 workspace 状态仍按各自 `.pd/config.yaml` / `.pd/state.db` 读取。

## 6. 后台吞吐观测示例

真实 CLI smoke（临时 injected pd-home + 一个 seeded workspace）输出包含：

```text
readiness: ready=1 blocked=0 retry-not-due=0 dependency-failed=0
queue(obs):  pending=1 retry_wait=0(due=0 backoff=0) leased=0(expired=0) failed=0 review=0; oldest-wait 27s (dreamer/pending)
runs(24h):  attempted=0 succeeded=0 failed=0 active=0
```

该 smoke 同时证明：

- 真实 `node packages/pd-cli/dist/index.js service status` 入口消费新机制；
- human output 可读；
- `--json` 输出仍是单个可解析 JSON 文档；
- workspace isolation 按各自 state.db 读取。

## 7. 测试执行结果

已通过：

- `packages/create-principles-disciple` focused UX/provisioning tests：`install-output-ux` + `install-summary` + `service-host-provisioning` 合计 62 passed，3 skipped。
- create installer 相关回归：51 passed（由 P2 实现代理执行）。
- `packages/pd-cli` service-host/observability focused tests：48 passed（`execution-observability`、`service-status-observability`、`service-status-compose`、`managed-run`）。
- `packages/principles-core` installer config parity：5 passed（包含 Pain 三开关默认值 drift guard）。
- `packages/host-runtime` full-chain scope tests：3 passed。
- 既有 sibling fairness suite：7 passed（Phase 1 验证）。
- `queue-actionability`：7 passed（Phase 1 验证）。
- `pd-console agent-metadata`：17 passed（Phase 1 验证）。
- `npx tsc --noEmit`：`principles-core`、`create-principles-disciple`、`pd-cli` 在评审修复后通过；`pd-console`、`host-runtime` 的最终相关变更均在此前 typecheck 通过时已经存在。
- `packages/create-principles-disciple` build 通过（P2 实现代理验证）。
- `packages/pd-cli` build 通过，dist hygiene 检查通过。
- `git diff --check` 在评审修复前通过；最终交付前复跑。
- 真实 CLI smoke：`service status --json` exit 0 且 stdout 可 JSON parse；human smoke 展示 readiness/queue/run 行。

P1 新 full-chain scope 测试还做过双向 mutation 验证：always-full-chain 使 explicit-off 测试变红；always-dreamer-only 使 default/sparse-config 测试变红。

`npm run error:context -- --base origin/main` 已运行。HIGH hits：EP-03、EP-02、EP-04、EP-06、EP-14、EP-12、EP-09、EP-05、EP-11、EP-07。处置要点：生产入口由 built CLI smoke 与 composer/provisioning 集成测试覆盖；JSON 契约保持 additive 且人类输出与 JSON 语义一致；新增用户字符串走 `t()` 且中英 key 对齐；create/pd-cli build 与 dist hygiene 通过；installer 写宿主路径由既有 sandboxed provisioning/host tests 覆盖；负控覆盖 malformed config、missing/corrupt state.db、explicit false override、non-supporting adapter、manual/failed host result。仍未完全机械化的是完整 built-CLI + seeded workspace 的 CI 级 contract test，已列为未完成事项。

## 8. 未完成事项及原因

1. **没有真实 OpenClaw Gateway 首次启动 smoke。** 本环境未执行真实宿主安装/启动；OpenClaw declaration/evidence 的端到端恢复仍需要真实用户环境验证。
2. **没有真实 OS scheduler 注册/启用。** 为避免修改真实机器调度器，只做了 injected temp-home CLI smoke 和单元/集成测试。
3. **runner-level per-cycle skip 计数仍不能从 `runs` 表还原。** 本次已投射 service-cycle admission skip 证据，但 runner 内部 skip 事件仍无跨宿主统一持久化事实；不能伪造任务级 skip 总数。
4. **Console 页面未新增独立观测页。** 按最小变更原则复用 `pd service status`；Console 已可读取同一 service-status 契约，但专门 UI polish 不属于本次最小交付。
5. **installer Pain projection 仍是本地镜像，但已有 drift guard。** 因 installer 不能 runtime-depend on `@principles/core`，镜像保留；新增 core-side parity test 将三个默认值钉到 registry。
6. **sibling-host refresh failure 的 aggregate success 语义未在本任务重定义。** 本次把 refresh 结果补成 typed `hostRefreshInstalls` 证据，但是否应让 refresh failure 改变 overall `success` 属于既有安装事务语义决策，需单独评估兼容性；本任务没有静默隐藏该失败。
7. **copy/paste 命令的跨平台 shell quoting 仍是遗留硬化项。** 现有 installer 输出大量使用双引号包路径；本次没有建立统一 platform-aware shell quoting helper。普通路径可正常工作，但含 shell 元字符的路径在手工复制到 shell 时仍需用户谨慎；这不是自动执行路径，installer 本身不会 eval 这些字符串。
8. **full-chain 生产路径测试证明 philosopher 被纳入扫描，但未构造到 terminal rollout_reviewer 的完整长链。** 代码语义审查确认六 runner 范围；终端长链仍建议作为后续更强集成测试。
9. **CLI-level service-status 自动化 contract test 仍主要靠 compose/handler 单测加真实 smoke。** 尚未增加一个每次 CI 都启动完整 built CLI subprocess、同时注入真实 workspace fixture 的端到端测试；本轮已用人工/脚本 smoke 验证。

## 9. 架构复用情况

复用而非新建：

- installer 既有 JSON/human output；
- 既有 host install/manual action evidence；
- 既有 `.pd/config.yaml` feature 配置；
- 既有 OpenClaw readiness probe；
- `SqliteTaskStore.aggregatePipelineHealth`；
- `SqliteTaskStore.listTasks`；
- `SqliteRunStore.listStageRunSamples`；
- `InternalizationQueueReadModel`；
- `pd.service-status.v1` composition；
- `pd service status` human/JSON output。

未引入：

- 新数据库；
- 新 scheduler；
- 新配置体系；
- 新授权管理系统；
- 新 Console 管理页；
- 新并发 consumer；
- lease/retry/priority/interval 行为变化。

## 10. 最终风险评估

### 已降低的风险

- 新用户不再容易把 `host=none` 误解为安装失败或宿主已接入。
- 用户能区分 signal collection、automatic Pain submission、internalization auto consumer。
- OpenClaw readiness failure 具有可执行恢复指引。
- Owner 能区分 pending、ready、retry backoff、blocked、dependency failed、leased、failed、needs human review。
- 单个 workspace 状态损坏不会拖垮整个 service status。

### 剩余风险

- installer 三开关默认值镜像仍有长期维护风险，但现有 core-side parity test 会在 drift 时失败；runtime registry 仍是权威。
- exact readiness 需要读取 queue read model；在极端锁竞争或 DB 异常下会 truthful unavailable，但不会伪造 ready。
- 24h run metrics 受 run sample limit 限制；达到上限时输出明确 lower-bound/cap 标记。
- 真实 OpenClaw/Codex/WorkBuddy 生产组合仍需真实环境验收；文档和测试通过不等于生产验收完成。

### 安全结论

本次没有放宽任何 Owner gate，没有改变 activation 状态机，没有自动开启默认关闭功能，没有采集 prompt、完整对话、API key、token、task payload 或错误正文。观测输出只包含计数、时间戳、时长和 task kind；不可用原因使用封闭分类，不透传底层第三方错误原文。
