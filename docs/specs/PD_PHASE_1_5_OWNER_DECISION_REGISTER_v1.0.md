# PD Phase 1.5 — Owner Decision Register

**文档类型：** Owner 决策清单 / 审批记录模板  
**版本：** v1.0  
**日期：** 2026-11-29  
**状态：** 全部待 Owner 明确批准；本文件不构成任何已生效授权  
**对应阶段：** PD Phase 1.5 — Evidence Infrastructure & Probe Trust Remediation

---

## 0. 决策摘要

Phase 1 的结果为 `INCOMPLETE / BLOCKED_WITH_EVIDENCE`。下一阶段需要把工程修复与 Owner 决策分开处理。

| ID | 决策事项 | 建议 | 当前状态 | 生效前置条件 |
|---|---|---|---|---|
| D6-b | 本次历史数据审计授权 | 批准限定 Purpose / Scope 的只读审计 | PENDING | Owner 明确批准 |
| D3-b | 重新采集一次含 Blob 的 T1 | 批准一次性受控快照 | PENDING | D3 决策明确 |
| B-1 | 历史 Turn Blob 范围 | 纳入 S01–S16 必要关联 Blob | PENDING | D6 + D3 + 范围确认 |
| E-1 | 16 条 Expectation 复核 | 首批先复核证据最强的 8 条 | PENDING | 获得授权并可查看原始证据 |
| S-1 | S01/S08 宿主归属 | 保持 `host_kind=NULL`，不推断 | RECOMMENDED | 当前即可按此原则执行 |
| F-1 | 全保真归档完整性核验 | 关闭已完成的 Hash 核验项，不宣称归档风险全部消失 | RECOMMENDED | Owner 确认关闭范围 |

**重要：** 建议项不等于 Owner 已批准。实施者不得把本表中的 `RECOMMENDED` 自动转成授权记录。

## 1. D6-b — 本次历史数据审计授权

### 1.1 建议决策

建议批准一个独立、限定范围的 D6，Purpose 精确使用：

`phase1-historical-dataset-audit`

不得复用 `intent-engineering-onoff` 的 Purpose。

### 1.2 建议授权范围

默认最小范围：

- Prompt V2 冻结样本 S01–S16；
- 每条样本完成审计所必需的关联 Turn / Tool / Session 证据；
- B-1 明确批准的必要历史 Turn Blob；
- 为验证来源分组和数据一致性所需的最小元数据。

不默认授权读取全部 106 条 Pain 的全保真内容。若实施者认为必须扩大到 106 条，应另行提交范围、目的和必要性说明。

### 1.3 建议允许操作

- 只读读取授权范围内的历史证据；
- 在隔离目录生成审计快照；
- 对隔离副本执行 Probe、Hash、结构性分析；
- 生成脱敏后的审计报告；
- 生成 Owner Expectation Review 材料。

### 1.4 明确禁止

- 修改生产数据库；
- 对历史记录进行原地回填；
- 模型训练、微调或评估集外用途；
- 向外部服务上传原始数据库或 Turn Blob；
- 读取与 S01–S16 审计无关的数据；
- 将数据用于其他 Purpose；
- 将授权扩大到长期自动采集。

### 1.5 必须填写的审批字段

| 字段 | Owner 决策 |
|---|---|
| Decision ID | 待填写 |
| Purpose | `phase1-historical-dataset-audit` |
| Case Scope | 建议 S01–S16 |
| Blob Scope | 由 B-1 明确 |
| Allowed Operations | 建议按 1.3 |
| Prohibited Operations | 建议按 1.4 |
| Storage Location | Owner 指定 |
| Access Control | Owner 指定 |
| Retention Period | Owner 指定 |
| Withdrawal Method | Owner 指定 |
| Effective At | Owner 填写 |
| Expires At | Owner 填写 |
| Approval Evidence | 受控审批记录 / 可验证来源 |

### 1.6 决策结果

- [ ] APPROVE — 按上述限制批准
- [ ] APPROVE_WITH_CHANGES — 修改后批准（必须填写修改项）
- [ ] REJECT — 不批准
- [ ] DEFER — 暂缓

Owner 修改意见：

```text
待填写
```

Owner / Approver：

```text
待填写
```

决策时间：

```text
待填写
```

---

## 2. D3-b — 一次性 T1 快照采集治理

### 2.1 建议决策

建议批准一次性、限定范围的 T1 快照采集。当前冻结快照只有 `state.db` 和 `trajectory.db`，缺少 `blob-manifest.json` 与 `blobs/`，因此无法满足 FULL_FIDELITY Probe 输入契约。

本次不默认批准长期定期采集。

### 2.2 必须明确的采集治理

| 字段 | 建议 |
|---|---|
| Cadence | 一次性采集 |
| Executor | Owner 指定的受控执行者 |
| Scope | S01–S16 所需数据及 B-1 批准的关联 Blob |
| Components | `state.db`、`trajectory.db`、Blob Manifest、Blob Payload |
| Manifest | `pd-lab-blob-manifest.v1` |
| Hash | SHA-256 |
| Consistency | 必须证明同一快照边界或声明的一致性窗口 |
| Storage | Owner 指定的受控位置 |
| Access | 只读、最小权限 |
| Retention | Owner 指定 |
| Failure Handling | 不完整采集不得标记 FULL_FIDELITY |

### 2.3 关键约束

- 不得将旧快照 DB 与新采集 Blob 拼接为同一 T1。
- 不得创建空 Manifest 以绕过 Guard。
- 不得用 `DB_ONLY` 冒充 `FULL_FIDELITY`。
- 若无法证明一致性，必须标记 `CONSISTENCY_UNPROVEN`。
- 采集后必须读回并重新校验 Hash。

### 2.4 决策结果

- [ ] APPROVE — 批准一次性采集
- [ ] APPROVE_WITH_CHANGES — 修改后批准
- [ ] REJECT — 不批准
- [ ] DEFER — 暂缓

执行者：

```text
待填写
```

存储位置：

```text
待填写
```

保留期限：

```text
待填写
```

其他限制：

```text
待填写
```

Owner / Approver：

```text
待填写
```

决策时间：

```text
待填写
```

---

## 3. B-1 — 历史 Turn Blob 是否纳入审计范围

### 3.1 建议决策

**建议纳入，但严格限定为 S01–S16 所需的关联 Turn Blob。**

理由：

- Expectation Labeling 需要判断 Owner 在 Pain 触发前实际表达了什么。
- 没有原始 Turn 内容，无法可靠区分当时已知期望与事后澄清。
- Blob 采集范围必须最小化，不应默认导出整个 Blob Store。

### 3.2 纳入边界

建议只纳入：

- S01–S16 对应 Pain 所关联的必要 Turn Blob；
- 为确认 Turn / Tool / Session 关系所必需的最小关联 Blob；
- 有明确证据引用、且 D6 Scope 覆盖的内容。

不得纳入：

- 无关 Session；
- 无关 Workspace；
- 无法说明与研究问题关系的 Blob；
- 未经授权的其他用户或 Owner 数据。

### 3.3 决策结果

- [ ] INCLUDE — 按最小必要范围纳入
- [ ] INCLUDE_WITH_LIMITS — 限定部分 Case / Blob（写明范围）
- [ ] EXCLUDE — 不纳入历史 Turn Blob
- [ ] DEFER — 暂缓

限制或排除理由：

```text
待填写
```

Owner / Approver：

```text
待填写
```

决策时间：

```text
待填写
```

---

## 4. E-1 — 16 条 Expectation 的 Owner 复核

### 4.1 建议决策

不建议一次性强制处理 16 条。先根据原始证据强度选出 8 条，提交 Owner 逐条复核。

8 条名单必须由实施者根据以下标准形成并提供证据引用，再由 Owner 确认：

1. 原始 Turn / 同期证据可访问；
2. 时间戳可信；
3. 可以定位 `pain.created_at`；
4. 期望内容能由原始证据支持；
5. 不依赖猜测性补全。

不得提前臆造 S01–S16 中哪 8 条最强，也不得只挑选最容易变成 READY 的样本。

### 4.2 允许的判断

| 判断 | 使用条件 |
|---|---|
| `EXPLICIT_AT_TIME` | 有证据证明期望在 Pain 触发前已经可见 |
| `LATER_CLARIFICATION` | Owner 在触发之后才澄清 |
| `RESEARCH_INFERENCE` | 研究者从证据推断，必须明确标记为推断 |
| `NO_DEFENSIBLE_EXPECTATION` | 没有足够证据形成可辩护期望 |

`NO_DEFENSIBLE_EXPECTATION` 是有效审查结果，不是失败，也不应强制补写 expectation。

### 4.3 决策结果

- [ ] APPROVE_FIRST_8 — 批准先复核证据最强的 8 条
- [ ] APPROVE_ALL_16 — 批准一次复核全部 16 条
- [ ] DEFER — 等待真实 Probe / Blob 采集后再决定
- [ ] REJECT — 不进行本轮复核

其他要求：

```text
待填写
```

Owner / Approver：

```text
待填写
```

决策时间：

```text
待填写
```

---

## 5. S-1 — S01 / S08 的宿主归属

### 5.1 建议决策

建议保持 S01 / S08 的 `host_kind=NULL`，状态记录为：

`SOURCE_PROVENANCE_UNRESOLVED`

不根据总体分布或同 Session 其他 Pain 推断宿主归属。

### 5.2 后续处理

在 D6 授权后，可以检查同期、可验证的宿主证据：

- 若存在证据：将证据与派生标注分开保存，保留原始 NULL。
- 若证据不存在或无法证明：保留 `SOURCE_PROVENANCE_UNRESOLVED`。
- 只有完成有记录的检索并确认无法恢复后，才可归档 `UNRECOVERABLE`。

### 5.3 决策结果

- [ ] APPROVE — 保持 NULL，仅允许同期证据核验
- [ ] APPROVE_WITH_CHANGES — 修改处理规则
- [ ] REJECT — 不接受该处理方案

Owner 意见：

```text
待填写
```

Owner / Approver：

```text
待填写
```

决策时间：

```text
待填写
```

---

## 6. F-1 — 全保真归档完整性核验关闭

### 6.1 已有证据

Phase 1 Owner Review Card 报告：

- 13/13 文件 Hash 复核通过；
- 1,319/1,319 Blob Hash 复核通过。

这支持关闭**本次清单范围内的完整性核验任务**。

### 6.2 不应扩大解释

Hash 全部一致只证明已纳入清单的对象在核验时与对应摘要一致，不证明：

- 最初采集范围完整；
- 缺失的 Blob 曾经被采集；
- 当前 T1 快照符合 FULL_FIDELITY；
- 归档保留、访问控制和撤回治理均无风险。

因此建议关闭“已列清单对象的 Hash 完整性复核”，但保留“快照范围完整性 / Blob 采集完整性”作为独立待办。

### 6.3 决策结果

- [ ] CLOSE_HASH_VERIFICATION_ONLY — 仅关闭 Hash 核验项
- [ ] KEEP_OPEN — 继续保持开放
- [ ] OTHER — 其他处理

Owner 意见：

```text
待填写
```

Owner / Approver：

```text
待填写
```

决策时间：

```text
待填写
```

---

## 7. 推荐审批顺序

```text
D6-b：明确本次历史数据审计授权
   |
   v
D3-b：批准一次性 T1 采集治理
   |
   v
B-1：确认 Turn Blob 纳入范围
   |
   v
执行 Blob-aware T1 Capture
   |
   v
真实 Probe + 重新生成 Inventory / Source Groups / Remediation Queue
   |
   v
E-1：Owner 复核首批 8 条 Expectation
```

S-1 可先按“保持 NULL、不推断”的原则执行，不需要等待数据采集；未来若检查同期证据，仍必须受 D6 范围约束。

F-1 可独立关闭 Hash 核验子任务，但不得据此关闭快照范围完整性风险。

Probe Trust Remediation 和 Snapshot Contract 的纯代码工作可以在 Owner 审批等待期间开展；任何全保真数据访问和新 T1 采集必须等待对应授权。

## 8. Owner 最终决策摘要

| 决策 ID | 结果 | Owner | 时间 | 记录引用 |
|---|---|---|---|---|
| D6-b | PENDING | — | — | — |
| D3-b | PENDING | — | — | — |
| B-1 | PENDING | — | — | — |
| E-1 | PENDING | — | — | — |
| S-1 | PENDING | — | — | — |
| F-1 | PENDING | — | — | — |

## 9. 授权生效声明

只有当 Owner 完成审批、审批记录进入受控存储、Probe 能够验证该记录且 Scope / Purpose / 时间窗口均匹配时，相关授权才生效。

本清单中的建议、勾选框、草稿字段和文字模板均不构成授权本身。
