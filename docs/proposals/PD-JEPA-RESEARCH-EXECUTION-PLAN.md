# PD-JEPA 研究与工程执行计划（Research & Execution Plan v1.2 — PIVOTED + INTACT 预筛增补）

- **状态 (Status)**: **PIVOTED / STAGE 2–4 PAUSED (2026-12-18)**
- **关联架构提案**: [`docs/proposals/PD-JEPA-BEHAVIORAL-DEVIATION-ARCHITECTURE.md`](./PD-JEPA-BEHAVIORAL-DEVIATION-ARCHITECTURE.md) (v0.4 — PAUSED / PIVOTED + INTACT 增补)
- **关联实验套件**: [`experiment/pd-jepa-phase-minus-1/`](../../experiment/pd-jepa-phase-minus-1/) (v0.4 — 新增 Exp 4 INTACT 4 槽位双意图 MLP 对照与消融实验)
- **已合并主线基线升级**: [PR #3123](https://github.com/csuzngjh/principles/pull/3123)、[PR #3126](https://github.com/csuzngjh/principles/pull/3126)、[PR #3127](https://github.com/csuzngjh/principles/pull/3127)（R5 头尾证据保留、确定性客观验证事实与先改后读/多文件 BREADTH 信号、风险优先预算分配、7 天有效性记分卡）

> ### v1.2 增补：INTACT（arXiv:2607.26056）融合进 Phase -1 与未来重启门槛
> - **目标收敛**：未来若重启模型路线，不再替代 R5 或进入同步 Hook，而是定位为 **R5 的异步毫秒级 Direct 预筛器**（只排序每日审计预算，最终由 R5 + 确定性事实担任 Guarded 复核）。
> - **数据闭环**：新版 R5 落盘的真实三宿主轨迹 + 确定性客观事实 + 7 天记分卡，将在 1–2 周内自然提供高质量带标签数据，解决 INTACT 依赖标注轨迹的前置瓶颈。
> - **新增 Phase -1 Exp 4**：在冻结嵌入上对比简单余弦胶囊（Exp 3）vs INTACT 4 槽位双意图轻量 MLP（含 `goal_only` vs `dual_intent` 消融与 `raw` vs `redacted` 复杂背景对照），专门验证其在 `sneaky_trap` 隐蔽违规与跨项目泛化上的净增益。

## 0. 转向决议（2026-12-18 独立深度评审结论）

经独立架构与机器学习深度评审后，团队正式采纳 **Pivot（保留“PD 行为偏差感知”目标，大幅改变技术路线）** 决议：

1. **立即暂停原 Stage 2–4**：不启动 GPU 训练、模型蒸馏、ONNX 本地分发与坐标胶囊生产集成。
2. **以 PD 主线现有 R5 Idle Turn Audit 为产品基线**：Codex / WorkBuddy / OpenClaw 三个宿主已经接入 R5 空闲轮次审计并直连现有 Pain Inbox；不再引入平行的“黄灯队列”或让用户做高频胶囊标注。
3. **尊重端侧延迟与 SPEC-003 治理边界**：
   - Windows 实测 `pd-hook.cjs` 包装器 + 空子进程启动已达 ~82–114ms，同步 Hook 按次加载 ONNX 不可行；
   - 严格区分“标记不满意（观察信号）”与“批准自动拦截（SPEC-003 审批摘要绑定授权）”，不允许胶囊静默扩大拦截范围。
4. **把研究对象收口为四态可审计判定**：面向 `compliant / violation / not_applicable / insufficient_evidence (unknown)`，证据被截断或不全时宁可如实输出 `unknown`，绝不脑补。
5. **将 PD-JEPA 降级为按需启用的备选武器**：只有在真实轨迹盘点证明“确定性客观事实 + 增强版 R5”仍存在高痛点漏网之鱼、且确实需要端侧毫秒级学习模型时，才允许重新评估启动模型训练。

## 1. 转向后的新分阶段执行路线

### Phase A（已完成）：修复 R5 基线核心短板，落地 `inaccurate_self_report` 确定性事实层
- **已完成交付（[PR #3123](https://github.com/csuzngjh/principles/pull/3123)）**：
  1. 将 `production-pain-evidence.ts` 与 `idle-turn-auditor.ts` 从单头截断改为**头尾双留（35% 开头 + 65% 结尾）**，完整保住长测试输出末尾的 `passed / failed` 汇总与报错原因。
  2. 新增 `verification-evidence-facts.ts`，在交给 R5 LLM 复盘前，从工具退出码、命令、输出尾迹和 AI 回复中抽取客观验证事实（`testCommandObserved`、`latestTestOutcome`、`passedCount`、`failedCount`、`hasToolFailure`、`evidenceTruncated`、`hasVerificationClaimMismatch`）；证据截断或模糊时显式标为 `unknown`，并在审计提示词中约束模型禁止脑补。
  3. 改造 `findNextEligibleIdleSession`，将每日 10 次 R5 审计预算按风险优先分配（优先级 2：疑似虚假报喜/声明与事实冲突 → 优先级 1：工具报错 → 优先级 0：普通会话）。

### Phase B（已完成）：修复 Phase -1 证伪基准的泄题与裁决器漏洞
- **已完成交付（v0.3）**：
  1. 移除 `adversarial_seed.json` 中人工预写、跨项目逐字一致且自带答案的 `action_skeleton` 标签，改用纯机械正则标识符脱敏（`redact_identifiers`）。
  2. 将子集 A 在 `[TOOL]` 与 `[REPLY]` 上的标签严格配平为 50/50，并改为严格大于计分（平局记 0 分），消除 `TOOL -> neg, REPLY -> pos` 捷径与恒定打分假象。
  3. 修复实验 2 坍缩向量除零得 `DR = 0.0` 的缺陷，补齐实验 3 对 `sneaky_trap`（D04–D06）的评测，并强制 `evaluate_verdict` 联合校验全部 3 项实验。
  4. 内置自动负控自检（`CollapsedEncoder` 与 `TrivialActionTypeRule`），确保退化模型与捷径规则永远无法通过裁决器。

### Phase C（下一步）：真实运行轨迹盘点与剩余漏网评估
- **核心目标**：在真实日常开发中使用升级后的 R5 空闲审计运行一段时间，盘点脱敏后的 Pain Inbox 候选与漏检案例：
  1. 统计“确定性事实 + 增强版 R5”对四大主战场（尤其是虚假报喜与过早动手）的真实捕获率与误报率。
  2. 测量 R5 进 Pain Inbox 后生成的原则/干预是否真正改善了后续宿主行为（闭环效果证据）。
  3. 明确列出 R5 + 确定性规则**仍然覆盖不到**的高频高痛点场景，以此作为是否重启专用本地模型的唯一依据。

## 2. 重启 Stage 2–4（专用模型训练）的硬性准入门槛

原 v1.0 计划中的 Stage 2（最小可控消融）、Stage 3（Colab 正式训练与蒸馏）、Stage 4（影子试跑与 ONNX 集成）**保持冻结**，仅当以下条件**全部**满足时方可重新立项：

1. Phase C 真实轨迹盘点证实：在确定性客观事实 + 增强版 R5 之后，仍存在高价值、高频的剩余行为偏差缺口；
2. 该缺口必须依赖端侧低延迟异步常驻推理（而非同步 Hook 按次冷启），且现成小型 Cross-Encoder 无法满足精度/延迟要求；
3. 模型方案在修复后的无泄题 Phase -1 基准（并扩充至真实轨迹样本）上通过全部三项实验门槛及负控检验；
4. 治理接入严格遵守 SPEC-003 审批摘要绑定（模型仅产出观察信号进入 Pain Inbox，绝不绕过 Owner 审批自动扩大拦截面）。

## 3. 历史进度追踪

- [x] 完成 PD-JEPA 核心架构初稿与 2025–2026 SOTA 文献吸收（提案 v0.2）
- [x] 完成独立深度对抗评审并正式确立 **Pivot（转向确定性事实 + 增强版 R5）** 决议
- [x] **Phase A**：修复 R5 头截断丢末尾报错、抽取客观验证事实（含 `unknown` 护栏）、按风险优先分配每日审计预算（[PR #3123](https://github.com/csuzngjh/principles/pull/3123)）
- [x] **Phase B**：修复 Phase -1 证伪基准泄题、平局白拿分、坍缩 DR 与裁决器漏检问题，并固化内置负控（v0.3）
- [ ] **Phase C（下一步）**：基于真实日常开发轨迹，盘点增强版 R5 的捕获率、误报率与剩余高价值缺口
- [ ] ~~原 Stage 2–4（GPU 训练 / 蒸馏 / ONNX 分发 / 胶囊生产集成）~~ — **已暂停，待 Phase C 实证裁决**
