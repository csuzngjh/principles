# feasibility — SPEC-PD-LAB-CORE-10 v0.3 真实样本可行性

基线 `1c755bfb01` + 本分支全部提交（8 个实施提交 + 并行会话 2 个提交经 rebase 吸收 + 1 个面收窄修复）· 2026-12-19 · 真实数据读取 0 次。

## 1. 机制侧可行性（离线已验证）

| 机制 | 状态 | 证据 |
|---|---|---|
| 采集入口 fail-closed | READY（机制） | admission-probe D6/fixture 入口门 + D6 决策 schema 全字段校验（v0.3 §4.1-2） |
| 快照获取 | READY（工具） | snapshot-and-discover.mjs 已参数化、无默认路径、backup API + blob manifest + PARTIAL_CONSISTENCY exit 1 |
| 逐表五决策 | READY（新） | core10-table-policy（本批）：KEEP/RESTORE_FROM_IMMUTABLE_PARENT/REBUILD/EXCLUDE_AS_NON_CAUSAL/REJECT 闭集 + CSV + 游标终局性 + 变形测试 |
| 时点视图/隔离 | READY | time-point-projection + time-point-workspace（#3129/#3148 已交付）+ V05 类诱饵负控 |
| 漏斗与准入账 | READY（新） | core10-funnel（本批）：九级漏斗 + 映射对账 + 分 lane 计数 + 派生不入自然 n |
| 四臂执行链 | READY（机制） | 两组双臂配对配置（A/D、B/C）+ pinned display-policy 臂构建 + exposure 内容级校验（#3129 已交付） |
| 计划槽对账 | READY（新） | core10-plan-slots（本批）：2gr/4gr/2gr + 冻结臂序 + 双向差集 |
| 逐请求授权/预算 | READY（新） | core 发送门 + attempt/role/settle/stop 账本 + 校准先行分支（本批 V13–V17） |
| 活体校准执行器 | READY（新） | lab:calibrate（本批）：合成演练 + 真实 BLOCKED 两模式，报告 schema 对齐资格器 |
| 资格器 | READY | t6-qualification 机械资格 + evidence 从实际字节重算 |
| 冻结复算 | READY | frozen-index 合成域不变 + 真实域 REAL_PENDING_EVIDENCE（本批） |
| 无发送演练 | READY（新） | lab:preflight CORE-10 演练（本批）：模式/上界/身份/缺口四块 |

## 2. 数据侧事实（实测，非预测）

| 事实 | 数值 | 来源 |
|---|---|---|
| 历史 Pain 信号 | 106 rows | PD_PRI1330 血缘审计 v1.2 |
| raw/verified/保守可用组 | 32 / 31 / **21 组** | 同上 |
| strict complete 事件 | **0/106** | 同上 |
| S01–S16 三路 READY | **12/2/0**，overall BLOCKED | PD_R4_T7B 扩容计划（PRI-1328 probe） |
| 唯一历史 D6 | `D6-b-20261201-PRI-1328` 已过期（2026-12-08） | 同上 |
| 受控原始快照 | 已删除 | 同上 |
| 前瞻采集 | 三宿主 wired（PR #2871）；BEHAVIOR_BRANCH 前置未齐 | 同上 |

**判定**：历史存量名义组数（21）> 探索目标（6–10），但三路 READY 现状为 **0**——真实可用组数完全取决于新 D3/D6 授权后的 admission probe + table-policy 逐表裁决实测，**不得以 21 预支**。SPEC §4.5：若实测 <6 组，走前向采集方案（lab:forward-auth 已具备 validate/create/withdraw）。

## 3. 补采缺口（若走前向）

- 到 50 组需 +29、到 100 组需 +79（扩容计划实测）。
- BEHAVIOR_BRANCH 前置：hostVersion/repoCommit/workspaceStateDigest 齐备前保持 NOT_EVALUATED。
- 前向授权需冻结：来源、窗口、纳入与去重规则、t0/t2 同期留存、停止条件、撤回与销毁责任人。

## 4. 结论

真实样本可行性 = **机制 READY，数据 BLOCKED**：全部机制已离线验证；数据侧无任何授权记录（D2–D6 全缺），历史三路 READY=0。解除路径：D3/D6 签发 → 控制采集 → admission probe + table-policy 裁决 → funnel 实测 → 达到冻结 g（建议 6）→ D2/D5 → 校准 → 资格 EXPLORATORY_ONLY → READY_TO_START 复核。
