# PD Phase 1.5 — Owner Expectation Review 材料（首批 8 条候选）

**日期：** 2026-11-29
**状态：** `OWNER_REVIEW_PENDING`（全部卡片）+ `BLOCKED_WITH_EVIDENCE`（最终定稿需 D6-b 授权读取原始 Turn 证据）
**数据来源声明：** 本材料全部基于**脱敏公开副本**（`experiment/prompt-v2/dataset/pain-dataset.json`，sha256 `eca679573f91f6b886ad01bae355bedb0001b8af585f60715c22f08f171b5487`）与 Phase 1 静态产物（provenance=STATIC_ANALYSIS）。**未读取任何原始 Turn 正文**（无 D6-b）。

## 0. 选择方法（TECH §8.1 / SPEC §R5）

按"原始证据完整性"排序，标准与当前可得证据的映射：

1. 结构链路完整度（pain anchor id / session 绑定 / 时间戳三要素齐备）— 来自 Phase 1 Recoverability 分析（A 类 = S15/S16）；
2. 校正证据在场（correctionEvidenceSamples：S04/S07/S09/S11/S12/S14 — dataset-manifest 冻结记录，最接近"同期 Owner 表达"的可验证形态）；
3. 不依赖猜测（S01/S08 因宿主归属未决 + 无轨迹，**不入选**）。

**候选名单（按证据强度降序）：S15, S16, S04, S07, S09, S11, S12, S14**

> SPEC §R5 要求："具体 Case ID 必须由实施者根据原始证据完整性排序后提交 Owner"。本名单是实施者建议，Owner 可替换任何成员；不建议以"容易 READY"为标准（S15/S16 恰恰结构最简，但 expectation 证据未必最强——这正是需要原始 Turn 才能裁定的部分）。

## 1. 审阅卡（8 张，字段按 SPEC §R5）

### Card S15
- Case ID: S15 ｜ Pain ID: 17（冻结 anchor id）｜ 分类: A（stage-a-only 结构完备）
- Session / Source Group: sg-<见 SOURCE_GROUPS.json> ｜ Pain 时间: 见冻结样本 created_at
- 原始 Turn 引用: **待 D6-b**（引用槽位：`trajectory.db:user_turns/assistant_turns @ session` + blob）
- Owner 原始表达: **待原始证据**
- 期望可见时间: 待定 ｜ 建议复核结果: `RESEARCH_INFERENCE`（在原始证据核验前不得更高）
- 证据来源: 脱敏副本 + 静态链路
- 不确定性: 无原始正文 → 无法区分当时显式/事后澄清
- 反证/歧义: stage-a-only = 无诊断任务，语义上下文最薄

### Card S16
同构 S15（Pain ID: 93）。同上边界。

### Cards S04 / S07 / S09 / S11 / S12 / S14（C 类，六张）
- 共同字段: 分类 C（行在冻结快照，完整使用受 D6/期望记录限制）；有诊断、到 Router、含 Scribe 产物（Phase 1 分层）
- 共同强度依据: 均属 correctionEvidenceSamples → 存在校正证据链（最可能的 EXPLICIT_AT_TIME 候选），但**校正样本的时间关系（触发前可见 vs 事后）只有原始 Turn 能证明**
- 每张卡: 原始 Turn 引用 = 待 D6-b；建议复核结果 = `RESEARCH_INFERENCE`（占位，Owner 依原始证据改判 `EXPLICIT_AT_TIME` / `LATER_CLARIFICATION` / `NO_DEFENSIBLE_EXPECTATION` 均为合法结果）
- 单卡差异化注记: S02/S04 共用 Session、S01/S08 共用 Session（来源组 14/16 事实），复核时注意同组样本的期望不可互推

## 2. Owner 复核操作说明

1. D6-b 批准并完成 §T1_CAPTURE 文档 §3 的序列后，本目录卡片的"待 D6-b"槽位以真实 Turn 引用（session/turn rowid/blob ref + digest）回填。
2. 逐条裁决 ∈ {EXPLICIT_AT_TIME, LATER_CLARIFICATION, RESEARCH_INFERENCE, NO_DEFENSIBLE_EXPECTATION}，附复核者与时间。
3. `EXPLICIT_AT_TIME` 必须附触发前可见证据；`LATER_CLARIFICATION` 保留事后性质；`NO_DEFENSIBLE_EXPECTATION` 是合法结果，不强制补写。
4. 复核结果落 `--expectations` 记录文件（schema 已被 probe 强校验：basis 必填、visibleAt 时间关系、FUTURE_INFORMATION 硬阻断）。

### 4a. `NO_DEFENSIBLE_EXPECTATION` 的记录编码（评审轮 2 澄清）

probe 的期望加载器 `basis` 闭集只接受 `EXPLICIT_AT_TIME | LATER_CLARIFICATION | RESEARCH_INFERENCE`（`NO_DEFENSIBLE_EXPECTATION` 是**复核结果**，不是证据 basis——SPEC §R5 两者是不同字段）。无可辩护期望的样本按以下方式编码，语义为"研究者判定无原料，labeling 保持不可 READY，不伪造可辩护期望"：

```json
{
  "S07": {
    "expectationId": "exp-S07-no-defensible",
    "basis": "RESEARCH_INFERENCE",
    "resolved": false,
    "visibleAt": "<与 pain.created_at 的关系如实填写>",
    "dependsOnToolOutput": false
  }
}
```

- `basis: RESEARCH_INFERENCE`（载体 basis，非主张 Owner 曾表达期望）
- `resolved: false` → probe 判 `EXPECTATION_UNRESOLVED`，`EXPECTATION_LABELING` 保持 **BLOCKED**（这正是无可辩护期望的正确准入结果；它**不是**失败状态）
- **禁止**把该结果编码为 `basis: "NO_DEFENSIBLE_EXPECTATION"`——会被加载器整批拒绝（invalid structure, exit 1）
- 复核者/时间/理由记录在卡片与本文件，不进 probe 输入（probe 契约不含人名等 Owner 身份字段）

## 3. 明确不做的事

- 不以本材料的建议 basis 冒充 Owner 期望；
- 不在无原始证据时把任何卡标为 EXPLICIT_AT_TIME；
- 不因 8 条未复核而阻塞其他 Gate（其他 Gate 均已按合成验证路径完成）。
