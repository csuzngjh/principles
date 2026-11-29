# PD Phase 1.5 — Blob-aware T1 Capture / Real Probe：BLOCKED_WITH_EVIDENCE 记录

**日期：** 2026-11-29
**状态：** `BLOCKED_WITH_EVIDENCE`（授权边界，非工程阻塞）

## 1. 缺少的决策（Owner Decision Register 状态）

| 决策 | 状态 | 阻断的工作 |
|---|---|---|
| D6-b（`phase1-historical-dataset-audit` 全保真审计授权） | PENDING | 读取冻结 T1 / 真实 Probe / 真实派生产物 |
| D3-b（一次性含 Blob 的 T1 采集治理） | PENDING | 新 T1 采集 |
| B-1（S01–S16 关联 Turn Blob 纳入范围） | PENDING | 采集范围定界 |
| E-1（首批 8 条 Expectation Owner 复核） | PENDING | Expectation 最终标注 |

**未伪造、未自动批准、未读取受限数据的声明**：本次实施全程未对 `artifacts/pri-1245-prompt-v2-fidelity-backup/` 下任何数据库执行 SQL 打开；对真实数据的唯一接触是 Phase 1 已有的公开产物（脱敏数据集副本、digest、计数）。生产 `state.db` / `trajectory.db` 零修改、零写入。

## 2. 已完成的代码与测试（不依赖授权的部分）

- Probe 的 FULL_FIDELITY / DB_ONLY 输入契约与全部负向测试（见 SNAPSHOT_CONTRACT / TEST_MATRIX）。
- D6/D3 决策引用的**校验机制**（合成授权 Fixture 验证了授权失败路径、撤回路径、Scope 越权路径——正是授权未到时应当验证的东西）。
- Blob-aware 采集生产者：`snapshot-and-discover.mjs` 现在在同一时点产出双 DB + blobs/ + blob-manifest + **snapshot-manifest**（D3/D6 引用经 `--d3-ref/--d6-ref` 记录），采集后读回校验链完备。D3-b 批准后，采集本身是一次受控命令执行，无新工程工作。
- AB 实验臂 HISTORICAL_REPLAY 初始化（R8）。

## 3. D6-b/D3-b 批准后的执行序列（待 Owner 触发）

```text
1. Owner 按 Decision Register §1.5/§2.2 填写字段并在受控登记册落记录
   （D6 purpose 固定 = phase1-historical-dataset-audit；probe 将逐字校验）。
2. 运行受控采集：
   node experiment/prompt-v2/scripts/snapshot-and-discover.mjs \
     --source-workspace <PD workspace> --out <受控目录> \
     --d3-ref <D3-b 记录id> --d6-ref <D6-b 记录id> --executor <执行者>
3. 生成绑定该 dataset digest 的 D6 决策文件（含 approvalEvidence 锚），
   并登记 decisionId（撤回登记表已就绪）。
4. 运行真实 Probe：
   node scripts/dev/pd-lab/admission-probe.mjs \
     --dataset experiment/prompt-v2/dataset/pain-dataset.json \
     --snapshot <新 T1>/snapshot \
     --study-purpose phase1-historical-dataset-audit \
     --d6-decision <D6 文件> --authorizations <per-case 记录> \
     --expectations <Owner 复核后的记录> --out <新输出目录>
5. 以 PROBE_EXECUTION provenance 重新生成 Inventory / Source Groups /
   Remediation Queue / Quality Summary（同一 datasetSha256），
   旧静态产物保留为历史证据不覆盖。
6. Owner 复核首批 8 条 Expectation（材料已备：PD_PHASE15_EXPECTATION_REVIEW_MATERIALS.md）。
```

## 4. 不确定性与边界

- 新采集将产生**新时点**快照；若 Owner 的研究问题绑定"冻结于 2026-11-15 的历史时点"，则需评估新旧快照的口径差异（旧 T1 不可拼新 Blob——SPEC §11 禁止）。此项属 D3-b 批准时须明确的口径决策。
- `BEHAVIOR_BRANCH` 对历史样本的上界仍为 0：即使补齐 Blob 与授权，历史环境快照不存在，`ENVIRONMENT_UNAVAILABLE` 门保持（本任务已为**未来**样本接通环境证据前向通道）。
