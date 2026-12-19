# owner-card — SPEC-PD-LAB-CORE-10 v0.3 实施交付（PRI-1356）

> 日期：2026-12-19 · 基线 `1c755bfb01`（= origin/main，含 #3129/#3148）· 分支 `ai/adhoc-20261219-core10v03-wp0-reality-audit`
> 状态：**OFFLINE_VERIFIED** —— 全部离线工程完成并验证；真实部分（V22/V23 及 V24 真实半）NOT_RUN，D2–D6 零授权记录。
> **未启动正式研究实验；未修改生产核心原则；未合并未发布。**

## 1. 问题

SPEC-PD-LAB-CORE-10 v0.3 要求在 v0.2 已交付工程（#3129 T01–T17 + #3148 P1 缺口修复）之上，补齐真实探索实验准入的七类工程缺口（WP0–WP5），并交齐 G1–G7 证据与启动交接材料；真实样本、真实模型费用、真实 INTENT、Owner 盲评按 SPEC 集中提交决策材料、等待授权。

## 2. Before

计划槽算术无单一权威（preflight 各处自算）；逐表五决策、九级漏斗、无发送演练、活体校准执行器、冻结索引真实域均不存在；请求预算"名下即权威"（scripts 层 name-is-authority），无 attempt 级预扣/role 子限额/settle 证据/紧急停，无逐次发送门；`ab-eval`/`ab-diversity-eval` 对 CORE-10 无守卫；D6 入口门已落（#2831）但校准-资格顺序（§6.1）无执行器；历史数据 21 保守组但三路 READY=0、D6-b 已过期、快照已删除。

## 3. After

- **WP1**：`core10-table-policy`（逐表五决策闭集 + schemaDigest + consumerMap 未登记 REJECT + 游标终局性 + 中立性验证）与 `core10-funnel`（九级漏斗 + 账目自洽 + 双向映射对账 + lane 计数 + 派生不入自然 n + 脱敏报告）。
- **WP2**：`core10-plan-slots`（8 槽/单元：2gr/4gr/2gr + 冻结臂序 + 双向对账 CLI）；`ab-lib executionProof`（真实传输唯一替代路径，每次 spawn 重验窗口/环境名/D2 摘要/模型/预算/撤回）；`ab-eval`/`ab-diversity-eval` CORE-10 fail-closed 拒绝；`ab-preflight` CORE-10 无发送演练（模式/上界/身份/缺口四块，0 模型请求）。
- **WP3**：请求预算账本引擎入 core（注册 seam `pd-lab-request-budget`：attempt 原子预扣 + role 子限额 + settle 一次性 + unknown 保留预留 + 紧急停标记文件）；`createResearchSendGateFetch`（每次发送前新鲜 stop/撤回复读、端点钉扎、redirect 拒绝）；L2 适配器/探针 fetch 线程穿透；`sendCalibrationRequest` 校准先行（资格前可发，无需 T6/D2-D6 输入）。
- **WP4**：`lab:calibrate`（合成演练：双席+顺序反平衡+确定性失败注入+flip rate 确定态分母+precisionTargetMet 重算；真实模式：BLOCKED 是合法结论）；frozen-index 追加真实域（REAL_DOMAIN_MISUSE / NOT_RUN_UNTIL_REAL_EVIDENCE）；T15 专用回归 13 例。
- **WP5**：五份 Owner 决策材料（owner-decisions/preregistration-template/budget-template/feasibility/launch-runbook）+ acceptance.csv 41 行全回填 + 本卡。

## 4. 已复用的既有机制

PD-Lab 既有 Runner/Evaluator/Blindpack/Summary 链（`npm run lab:*`）；t6-qualification 引擎与 `pd-lab-judge-calibration.v1` schema（本批为消费端）；time-point-workspace/projection（#3129）；judge-protocol jp-pd-lab@1；`assertRunIdentity` 五类漂移守卫；io-seam 注册表机制（PRI-462）；decision-revocations.json 撤回登记。

## 5. Complexity Delta

| 项 | 值 |
|---|---|
| 新持久真相 | YES ×2——core 请求预算账本（文件型，注册 io-seam）；各 CLI 写一次输出（write-once，exit 2 拒覆盖）。账本为 SPEC §8.3 唯一权威，无第二真相；preflight/eval 校准均改为消费同一 plan-slots 权威 |
| 新持久 schema/state | YES——账本 JSON schema + `pd-lab-judge-calibration.v1`（复用既有契约的消费端）+ plan/funnel/table-policy 输出 schema |
| 新子系统/后台进程 | NO（全部一次性 CLI，无常驻进程） |
| 新公共抽象 | YES——`createRequestBudget`/`createResearchSendGateFetch`（core runtime 导出）+ 5 个 scripts 模块；每项均有当前真实消费者（V13–V17 测试 + CLI 冒烟） |
| 新特性开关 | NO——模式由 config.executionProof 有无决定，无 flag |
| 新跨包依赖 | YES——scripts/experiment 消费 `@principles/core/runtime/request-budget`（monorepo 内，changeset 已附） |
| 新宿主特定行为 | NO |
| 新外部/网络能力 | NO 生产默认——发送门仅在 executionProof 批准时激活；默认路径仍为 fixture 字节锁离线 |

## 6. 设计理由（最小连贯解）

真实传输授权走"证据对象"（executionProof）而非新 schema 维度：预算/撤回/端点/窗口四事实本就存在于 D2 决策文件，验证器只读它们并在每次 spawn 重验——不新增第二授权真相。四臂研究由两组双臂配对配置实现，臂由 pinned display-policy 构建区分，不扩 schema。校准执行器真实模式以发送门为唯一 claim 权威（一次物理 attempt = 一条 claim），避免对同一次发送双重计费。账本引擎入 core 因 pd-cli child 与 harness 必须共享同一账本文件与同一引擎语义（单真相，§4 P1）。

## 7. 验证（G1–G7）

| 门 | 结论 | 证据 |
|---|---|---|
| G1 构建可复现 | PASS（离线） | 冻结基线 1c755bfb0 + 本分支全部提交；`typecheck:pd-lab-tests` 绿；worktree L1–L3 READY；io-seam 守卫（architecture-regression）+ core 适配层 157/157 绿；core export-surface 门 PASS（+4 已准入符号） |
| G2 数据可得 | BLOCKED | 三路 READY=0；21 保守组不得预支；D3/D6 零授权；解除路径见 feasibility.md §4 |
| G3 处理保真 | PASS（离线） | table-policy 17 例 + funnel 18 例（真实 schema 建库、V03/V04 全负例、CSV 往返、幂等重算）；plan-slots 28 例 |
| G4 权限边界 | PASS（离线）+ NOT_RUN（真实） | send-gate 14 例 + V17 校准授权 9 例（绑定不匹配零执行）；真实发送 NOT_RUN |
| G5 请求成本 | PASS（离线） | attempt 预扣=物理发送、step 不计费、边界值驱动断言最终值（ERR-134 形状）、崩溃保留预留、预算模板硬约束表 |
| G6 可恢复 | PASS（离线） | assertRunIdentity 五类漂移 + plan digest 复核 + settle 契约；真实恢复驱动启动期 NOT_RUN |
| G7 交接 | PASS | launch-runbook.md（验证过的命令形状）+ owner-decisions.md（D2–D6 材料齐）+ preregistration-template.md（18 项冻结表）+ budget-template.md |

门禁数字：`test:scripts:lab` 全量（终局数见 PR Task Risk Contract，基线 2255/0F）；`test:scripts:core` 绿；`error:context` diff 模式 8 HIGH + 5 MEDIUM 全部对账（见 PR Task Risk Contract）；`error:hotspots` 无强制裁决项；`check:error-handbook` OK（195 活跃模式）；`git diff origin/main...HEAD --check` 干净。

## 8. 风险

1. **child 内逐次预扣接线未完成**（runbook §3.4）：pd-cli `runtime-adapter-resolver` 构造 gate 并注入 `config.fetch` 是启动前最后一步，无 D2 时无真实 child 发送可验证——已如实记录为 NOT_RUN 并写入启动委派。
2. 多代理并发事件：本批执行期间两个子代理与主会话共享同一 worktree，中途提交曾扫入在途文件快照（内容与当时写入逐字节一致，最终版后续提交覆盖）；三个会话均未互相覆盖终稿，但 git-2 单写者纪律在"同一主会话派生的并行子代理"场景下的适用性值得 Owner 审视（子代理为只读+写新文件的受控协作，未触碰彼此文件）。
3. 历史 21 组是名义数；实测 <6 组时走前向采集（§4.5），预算随之变化。

## 9. 回滚/恢复

纯增量 scripts/experiment 交付 + core 新导出（窄子路径，additive-only）：revert 本分支全部提交即可整体移除，不影响既有 PD-Lab 合成链（T17 合成域回归仍绿为证）；账本文件是运行时产物非安装产物。

## 10. 后续（本批未纳入）

pd-cli runtime-adapter-resolver gate 接线（启动委派第一步）；D2–D6 Owner 决策（材料已备）；真实快照采集后的 table-policy/funnel 实测；lab:forward-auth 前向采集（若实测 <6 组）；`verify:merge`/CI 为 Owner 合并门（本批未跑全量 verify:merge，按 §25 属 CI 职责）。
